// 密集页的降级清洗（第 3 章 p129–139 专用，2026-11-10 实测产物）。
//
// 为什么需要它：完整 `CLEAN_SYSTEM_PROMPT` 有 10 条细则 + 图 bbox 约定，
// 在「答案与解析」这类密集页上，`glm-5.3-flash` 即使 `reasoning_effort=low`
// 也会把单次请求拖过 290s 硬上限（连续 11 页全超时）。同一张图换成**规则等价但更短**的
// 提示词，33s 就出正文（见 docs/15 §14.17）。这不是「换个提示词碰运气」：
// 精简版保留了页眉清理、硬换行合并、表格、LaTeX、题号/选项、图注 + bbox 全部硬约定，
// 只删掉解释性文字与重复举例。
//
// 用法：
//   npx tsx scripts/clean-dense-pages.ts --pdf <book.pdf> --pages 129-139 \
//     --cache-dir .cache/vision-clean-jw-ch3-low [--concurrency 2] [--force]
//
// 它**只补写页缓存**（格式与 `cleanPdfToMarkdown` 完全一致，多带一个 `fallback:true`
// 记来源），之后重跑 `vision-clean.ts --pages 63-139` 就会命中 77 页缓存、
// 拼出完整 md 并裁图。这样降级路径不污染主链路的默认行为。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { CLEAN_VERSION, normalizeCleanOutput } from '../../packages/core/src/ingest/vision-clean.js'
import { chatDetailed, loadVisionConfig, type ChatMessage } from '../../packages/core/src/llm/client.js'
import { withTransientRetry } from '../../packages/core/src/llm/retry.js'

/** 与 `CLEAN_SYSTEM_PROMPT` 规则等价的精简版：删解释、留硬约定。 */
export const CONDENSED_SYSTEM_PROMPT = `你是教材版面清洗器。看页面图片，输出这一页的干净 Markdown，不要任何解释、JSON 或代码围栏。
1. 内容以图片为准，忠实还原：不解题、不补充、不改写措辞。
2. 删掉页眉、页脚、页码；正文里作为章节标题的「3.x」保留并转成 ## / ###。
3. 合并被排版切断的硬换行，段落间空一行。
4. 表格（含「图 x.y」这种表格式编号图：帧格式、字段布局、编码表、对比表）重排成 Markdown 表格，表前单独一行写 \`**图 x.y 标题**\` / \`**表 x.y 标题**\` 保住编号，**不要留图**；公式用 $...$（行内）/ $$...$$（独立行），竖式用 $$\begin{array}{...}…\end{array}$$。
5. 题号与选项原样保留：\`01.\`、\`A.\` 各自占一行，不要把选项并进题干或挤成一行。
6. 图：只有 Markdown 表达不出来的（拓扑、状态、时序、流程、层次框图、坐标曲线、界面照片）才写 \`⟦图N：画面内容与可读标注⟧\`，紧接着一行 \`<!-- fig:N|bbox=x1,y1,x2,y2 -->\`（四个 0–1000 归一化整数，恰好框住整图含图注）；没有图两行都不写，一页多图按顺序各写一组。表格、公式、竖式不算图。
7. 看不清的字写 ⟦?⟧，不要猜。`

interface Args {
  pdf: string
  pages: number[]
  cacheDir: string
  dpi: number
  concurrency: number
  force: boolean
}

function get(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

function parsePages(spec?: string): number[] {
  if (!spec) return []
  const out: number[] = []
  for (const part of spec.split(',')) {
    const s = part.trim()
    if (!s) continue
    if (s.includes('-')) {
      const [a, b] = s.split('-').map((x) => Number(x.trim()))
      if (Number.isFinite(a) && Number.isFinite(b) && a! <= b!) {
        for (let i = a!; i <= b!; i++) out.push(i)
      }
    } else if (Number.isFinite(Number(s))) out.push(Number(s))
  }
  return [...new Set(out)].sort((a, b) => a - b)
}

const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/scripts/clean-dense-pages.ts')
if (isMain) {
  process.loadEnvFile(resolve('.env'))
  const argv = process.argv.slice(2)
  const pdf = get(argv, 'pdf')
  const pages = parsePages(get(argv, 'pages'))
  if (!pdf || !pages.length) {
    console.error('用法：--pdf <book.pdf> --pages 129-139 --cache-dir <目录> [--dpi 200] [--concurrency 2] [--force]')
    process.exit(2)
  }
  const args: Args = {
    pdf: resolve(pdf),
    pages,
    cacheDir: resolve(get(argv, 'cache-dir') ?? join('.cache', 'vision-clean', 'dense')),
    dpi: Number(get(argv, 'dpi') ?? 200),
    concurrency: Number(get(argv, 'concurrency') ?? 2),
    force: argv.includes('--force'),
  }
  await main(args)
}

async function main(args: Args): Promise<void> {
  const cfg = loadVisionConfig()
  const fileHash = createHash('sha256').update(readFileSync(args.pdf)).digest('hex')
  const pngDir = join(args.cacheDir, 'png')
  await mkdir(args.cacheDir, { recursive: true })

  const todo: number[] = []
  for (const page of args.pages) {
    const cache = join(args.cacheDir, `p${String(page).padStart(4, '0')}.json`)
    const png = join(pngDir, `p${String(page).padStart(4, '0')}.png`)
    if (!args.force && existsSync(cache)) continue
    if (!existsSync(png)) {
      console.log(`✗ 第 ${page} 页没有渲染图 ${png}（先跑一次 vision-clean 生成 PNG）`)
      continue
    }
    todo.push(page)
  }
  console.log(`降级清洗 ${todo.length} 页 → ${args.cacheDir}（模型 ${cfg.model}）`)

  let cursor = 0
  let ok = 0
  const failed: number[] = []
  const conc = Math.max(1, Math.min(args.concurrency, todo.length || 1))
  const worker = async (): Promise<void> => {
    for (;;) {
      const page = todo[cursor++]
      if (page === undefined) return
      const t0 = Date.now()
      try {
        const buf = readFileSync(join(pngDir, `p${String(page).padStart(4, '0')}.png`))
        const messages: ChatMessage[] = [
          { role: 'system', content: CONDENSED_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              { type: 'text', text: `清洗第 ${page} 页。只输出这一页的 Markdown 正文。` },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${buf.toString('base64')}` } },
            ],
          },
        ]
        const r = await withTransientRetry(
          () =>
            chatDetailed(cfg, messages, {
              maxTokens: 16384,
              temperature: 0,
              timeoutMs: 290_000,
              extraBody: { reasoning_effort: 'low' },
            }),
          {
            onRetry: ({ attempt, kind, delayMs }) =>
              console.log(`  第 ${page} 页瞬时失败(${kind}) 第 ${attempt} 次，${delayMs}ms 后重试`),
          },
        )
        if (r.truncated) throw new Error('清洗输出被截断')
        const md = normalizeCleanOutput(r.content)
        if (!md) throw new Error('返回空正文')
        const captions = md.split('\n').filter((l) => l.startsWith('⟦图')).length
        const boxes = md.split('\n').filter((l) => l.startsWith('<!-- fig:')).length
        if (captions !== boxes) throw new Error(`图注 ${captions} 条 / bbox ${boxes} 条不配对`)
        await writeFile(
          join(args.cacheDir, `p${String(page).padStart(4, '0')}.json`),
          JSON.stringify({
            markdown: md,
            model: cfg.model,
            dpi: args.dpi,
            v: CLEAN_VERSION,
            file: fileHash,
            effort: 'low',
            fallback: true,
            prompt: 'condensed-v2',
          }),
          'utf8',
        )
        ok++
        console.log(
          `  ✓ 第 ${page} 页 ${((Date.now() - t0) / 1000).toFixed(0)}s / ${md.length} 字 / 图 ${captions}`,
        )
      } catch (e) {
        failed.push(page)
        console.log(`  ✗ 第 ${page} 页 ${(e as Error).message.slice(0, 100)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: conc }, () => worker()))
  console.log(`\n完成 ${ok}/${todo.length}，失败 ${failed.length}${failed.length ? `：${failed.join(',')}` : ''}`)
  if (failed.length) process.exitCode = 1
}
