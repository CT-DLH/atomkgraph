// 视觉转写实验台（R38）：把页面图片交给视觉模型做**逐字转录**，用于验证
// 「视觉模型会不会改写题干」这个假设——不猜，跑真实页面。
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/vision-transcribe.ts \
//     --image .cache/vision-test/p1.png [--image p2.png] [--model z-ai/glm-5.3-flash] [--out 文件]
//
// 只输出模型返回的原文，不做任何后处理（后处理会把「改写」这件事藏起来）。

import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'

import { chatDetailed, type ChatMessage } from '../../packages/core/src/llm/client.js'
import {
  DEFAULT_VISION_MAX_TOKENS,
  DEFAULT_VISION_TIMEOUT_MS,
  TRANSCRIBE_PROMPT,
  parseTranscript,
} from '../../packages/core/src/ingest/vision-ocr.js'

// 提示词只有一份，和线上链路共用（复制一份必然漂移）

interface Args {
  images: string[]
  model: string
  out?: string
  /** 文本层文件：与图片一起发给模型，验证「文字 + 图片」双通道的效果 */
  native?: string
  maxTokens: number
  /** 只打印模型返回的原文，不做结构化解析 */
  raw: boolean
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    images: [],
    model: process.env.LLM_VISION_MODEL ?? 'z-ai/glm-5.3-flash',
    maxTokens: DEFAULT_VISION_MAX_TOKENS,
    raw: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--image') args.images.push(argv[++i] ?? '')
    else if (a === '--model') args.model = argv[++i] ?? args.model
    else if (a === '--out') args.out = argv[++i]
    else if (a === '--native') args.native = argv[++i]
    else if (a === '--max-tokens') args.maxTokens = Number(argv[++i])
    else if (a === '--raw') args.raw = true
    else if (a === '--help' || a === '-h') {
      console.log(
        '用法：--image <png> [--image ...] [--model 模型名] [--native <txt>] ' +
          '[--max-tokens N] [--raw] [--out 输出文件]',
      )
      process.exit(0)
    } else throw new Error(`未知参数：${a}`)
  }
  if (args.images.length === 0) throw new Error('至少给一个 --image')
  return args
}

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

async function dataUrl(path: string): Promise<string> {
  const ext = extname(path).toLowerCase()
  const mime = MIME[ext]
  if (!mime) throw new Error(`不支持的图片格式：${ext}`)
  const buf = await readFile(path)
  return `data:${mime};base64,${buf.toString('base64')}`
}

async function main(): Promise<void> {
  process.loadEnvFile('.env')
  const args = parseArgs(process.argv.slice(2))

  const cfg = {
    provider: (process.env.LLM_SPLIT_PROVIDER ?? 'nvidia') as 'nvidia',
    model: args.model,
    apiKey: process.env.NVIDIA_API_KEY ?? '',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
  }
  if (!cfg.apiKey) throw new Error('NVIDIA_API_KEY 为空')

  // 提示词的措辞要和线上链路一致：这里说「仅供参考」，线上就不能说「照着改」，
  // 否则实验台的结论搬不到生产（R38 的教训：提示词差一句，改写率完全不同）
  const native = args.native ? (await readFile(args.native, 'utf8')).trim() : ''
  const lead = native
    ? `逐字转录这一页。\n\n【文本层（仅供定位，可能有错，一切以图片为准）】\n${native}`
    : '逐字转录这一页。（这一页没有可用的文本层，全部内容请从图片读取。）'
  const parts: ChatMessage['content'] = [{ type: 'text', text: lead }]
  for (const img of args.images) {
    ;(parts as Array<{ type: string; image_url?: { url: string } }>).push({ type: 'image_url', image_url: { url: await dataUrl(img) } })
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: TRANSCRIBE_PROMPT },
    { role: 'user', content: parts },
  ]

  const t0 = Date.now()
  const r = await chatDetailed(cfg, messages, {
    maxTokens: args.maxTokens,
    temperature: 0,
    json: true,
    timeoutMs: DEFAULT_VISION_TIMEOUT_MS,
  })
  const ms = Date.now() - t0

  console.error(
    `[视觉] ${args.model}｜${args.images.map((p) => basename(p)).join(', ')}｜${ms}ms｜` +
      `finish=${r.finish_reason}｜${r.content.length} 字｜` +
      `tokens in/out=${r.usage?.prompt_tokens ?? '?'}/${r.usage?.completion_tokens ?? '?'}` +
      `${r.truncated ? '｜⚠ 被截断' : ''}`,
  )

  if (args.out) {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(args.out, r.content, 'utf8')
    console.error(`[视觉] 已写入 ${args.out}`)
  }
  if (args.raw) {
    console.log(r.content)
    return
  }

  const t = parseTranscript(r.content)
  console.log(t.text)
  console.error(
    `---\n[结构] 图/表 ${t.figures.length} 处｜承接上文=${t.starts_mid_content ? '是' : '否'}｜` +
      `续到下页=${t.continues_to_next ? '是' : '否'}｜存疑 ${t.unsure} 处${t.notes ? `｜备注：${t.notes}` : ''}`,
  )
  for (const f of t.figures) console.error(`  · ${f.label ? `${f.label}：` : ''}${f.desc}`)
}

void main().catch((e: unknown) => {
  console.error(`✗ ${(e as Error).message}`)
  process.exitCode = 1
})
