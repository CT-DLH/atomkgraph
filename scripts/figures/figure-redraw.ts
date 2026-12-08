// 教材插图重绘（R59 续）：让视觉模型把**裁剪出来的插图**重画成一份自包含 SVG。
//
// 想解决什么
// ──────────
// B 方案（视觉模型给图注 + bbox → 裁图 PNG）已经能拿到「位置正确、内容完整」的位图，
// 但它仍然是位图：暗色主题下一张白底 JPG 会刺眼、放大就糊、导出 PDF 体积暴涨、
// 文字不可搜索、也没法复用网页的配色。教材里大量插图其实是**纯线框 + 文字标注**
// （分层图、流程图、状态机、协议栈），这类图重画一遍完全可行，而且重画件比截图
// 更干净（没有扫描噪点、没有书眉残留、能跟随主题）。
//
// 但「可行」必须用证据说话，所以这个脚本是**试点探针**，不是默认流水线：
//   1. 硬校验：不允许把参考图嵌进来（`<image>` / `data:` / 外链），否则「重绘」变成
//      「截图转存」，白白多花一次模型调用；也不允许 `<script>`（这是静态图，不需要）。
//   2. 可量化：把「必须出现的文字」在图里逐字召回，给出 N/M 而不是「看起来还行」。
//   3. 可核对：渲染成 PNG（浅色 + 暗黑各一张），与原图并排放给人看。
//
// 为什么要贴参考图给模型：「结构」和「文字」都在像素里，只给图注描述等于让它凭想象画。
//
// 用法：
//   npx tsx scripts/figure-redraw.ts --png <裁图> --caption "图 2.7 多线程模型" \
//     --labels 用户线程,用户空间,内核空间,核心线程,多对一模型,一对一模型,多对多模型 \
//     --out scripts/output/redraw-p60
//   --force 忽略缓存重画；--theme light|dark|both（默认 both）
//
// 缓存：`.cache/figure-redraw/<hash>.json`。hash 含图片字节 + 提示词版本 + 模型名 +
// 画布宽度——改提示词就 `REDRAW_VERSION++`，与 `CLEAN_VERSION` 同一个道理。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { buildVizSrcdoc, type VizTheme } from '../../packages/shared/src/viz-theme.js'
import {
  FIGURE_SCENE_VERSION,
  parseFigureScene,
  renderSceneSvg,
  sceneAudit,
  sceneCanvas,
  scenePrompt,
  sceneTexts,
} from '../../packages/core/src/ingest/figure-scene.js'
import { chatDetailed, loadVisionConfig, type ChatMessage, type LLMConfig } from '../../packages/core/src/llm/client.js'
import { withTransientRetry } from '../../packages/core/src/llm/retry.js'
import { findBrowser } from '../../packages/core/src/services/browser.js'

/** 改提示词 / 输出约定就 +1：旧缓存必须作废（否则「改了规则却没生效」）。 */
export const REDRAW_VERSION = 1

/** 画布宽度（viewBox 单位）。宽度固定，高度按原图比例算。 */
export const REDRAW_CANVAS_W = 1000

/**
 * 重绘提示词。
 *
 * 写法上几处刻意的约束，每一条都对应一个「不写就会发生」的失败：
 * - **必须禁止 `<image>`/`data:`**：模型最省力的交差方式就是把参考图 base64 塞回去，
 *   看着「100% 还原」，实际一个矢量元素都没有。这条要写在「绝对禁止」里并单独强调。
 * - **颜色只能用 `var(--viz-*)`**：写死 `#000`/`#fff` 的图在暗色主题下要么全黑、
 *   要么一块刺眼白底。`fill="none"` 是例外（线框不填充）。
 * - **不要画背景矩形**：容器已经有底色，画一块白底等于把主题桥废掉。
 * - **字形与字号**：不定字号，模型会给 8px 的字，缩到正文宽度后根本看不清。
 * - **文字逐字照抄**：它很爱把「用户线程」简写成「线程」，或把 (a)(b)(c) 换成 1、2、3。
 */
export const REDRAW_SYSTEM_PROMPT = `你是教材插图重绘器。看**参考图**（教材里的一幅插图），把它重画成一份**自包含 SVG**。

只输出 SVG 源码本身：以 \`<svg\` 开头、\`</svg>\` 结尾。不要 Markdown 代码围栏、不要 HTML 外壳、不要任何解释文字。

【画什么】
1. 只画参考图里**这一幅图**：图内所有文字标注、线框、箭头、层次括号、(a)(b)(c) 这类子图编号。
   不要画图外的正文、页眉、页码；不要自己加标题或图注。
2. 结构必须一致：有几个子图就是几个；方框的相对位置与大小关系、箭头方向与连接关系、
   分层（如「用户空间 / 内核空间」带括号）都要照原图。宁可简化线条，不可改变拓扑。
3. **文字逐字照抄**参考图，不翻译、不改写、不补图里没有的字。看不清的写成 ?。
   给定的「必须出现的文字」是硬约束，每一个都要出现一次（可以在不同位置重复）。
4. 画布：\`viewBox="0 0 1000 H"\`，宽固定 1000，H 按参考图宽高比算（H ≈ 1000 × 图高 / 图宽）。
   根元素写 \`width="100%"\`，**不要**写 height 属性（比例由 viewBox 决定）。
5. 颜色只用网页主题变量，不要写死黑/白：
   文字 fill="var(--viz-fg)"，次要标注 fill="var(--viz-fg-muted)"，
   框线/箭头 stroke="var(--viz-border-strong)" 或 "var(--viz-fg-muted)"，
   填充 fill="var(--viz-panel)"，强调色 var(--viz-accent)。
   **不要**画整张背景矩形（容器已有底色）。
6. 元素只用 g / rect / line / path / polyline / text / tspan / defs / marker。
   箭头用 \`<defs><marker>\` 定义后以 marker-end 引用。
   font-size 用 14–18；在根 \`<g>\` 上设一次 \`font-family="'Microsoft YaHei','PingFang SC',sans-serif"\`。
   文字不要旋转、不要压到画布边界外。

【绝对禁止】（代码会直接拒绝这份输出）
- \`<image>\`、\`<foreignObject>\`、\`<script>\`、\`<iframe>\`、xlink:href
- 任何 \`data:\` 或 \`http\` 链接（根元素 xmlns 那一处命名空间除外）
- \`@import\`、外链字体、外链图片
**特别强调：不允许把参考图嵌入 SVG。**这是「重画」，不是「截图转存」——要的是矢量线框与文字。`

export interface SvgAudit {
  ok: boolean
  problems: string[]
  /** 从 `<text>` 里抽出的可见文字（已去标签、解实体、去空白）。 */
  texts: string[]
  viewBox?: string
  bytes: number
}

/**
 * 静态 SVG 的硬校验。
 *
 * 与 `auditHtml` 的分工：那个是「交互可视化」的准入（要求有脚本/canvas/svg、限体积），
 * 这个是「重绘插图」的准入——**恰好相反**：这里禁止脚本、禁止一切位图。
 * 两边都在做「拒绝」，但拒绝的东西不同，所以不合并。
 */
export function svgAudit(svg: string): SvgAudit {
  const raw = (svg ?? '').trim()
  const problems: string[] = []
  const bytes = new TextEncoder().encode(raw).length
  const texts = svgTexts(raw)

  if (!/^<svg[\s>]/i.test(raw)) problems.push('不是以 <svg 开头（模型可能加了围栏或解释文字）')
  if (!/<\/svg>\s*$/i.test(raw)) problems.push('没有以 </svg> 结尾（输出被截断？）')

  // 命名空间里的 http:// 是合法的，先摘掉再判外链。
  const noXmlns = raw.replace(/xmlns(:\w+)?="[^"]*"/gi, 'xmlns=""')
  if (/<image\b/i.test(noXmlns)) problems.push('含 <image>：把参考图嵌进来了，不是重绘')
  if (/<foreignObject\b/i.test(noXmlns)) problems.push('含 <foreignObject>：HTML 混进 SVG，导出会丢')
  if (/<script\b/i.test(noXmlns)) problems.push('含 <script>：静态插图不该有脚本')
  if (/\bdata:/i.test(noXmlns)) problems.push('含 data: 内联资源：基本等于嵌图')
  if (/\bhttps?:/i.test(noXmlns)) problems.push('含 http(s) 链接：外链会被 CSP 挡掉')
  if (/@import/i.test(noXmlns)) problems.push('含 @import：外链样式')
  if (texts.length === 0) problems.push('一个 <text> 都没有：图里的文字标注全丢了')

  const vb = /viewBox="([^"]+)"/i.exec(raw)?.[1]
  if (!vb) problems.push('缺少 viewBox：无法按容器缩放')
  else if (vb.trim().split(/[\s,]+/).length !== 4) problems.push(`viewBox 不是四个数：${vb}`)

  return { ok: problems.length === 0, problems, texts, ...(vb ? { viewBox: vb } : {}), bytes }
}

/** 抽出 SVG 里的可见文字（`<text>` 内可能还有 `<tspan>` 与实体）。 */
export function svgTexts(svg: string): string[] {
  const out: string[] = []
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(svg))) {
    const inner = m[1] ?? ''
    const t = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, '')
    if (t) out.push(t)
  }
  return out
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

export interface LabelRecall {
  total: number
  matched: number
  missing: string[]
}

/**
 * 标签召回：给一批「必须出现的文字」，看 SVG 里逐字出现了没有。
 *
 * 为什么不是「整串 join 起来做 includes」：模型常把「(a) 多对一模型」写成
 * `(a)` 与 `多对一模型` 两个 `<text>`（或同名 tspan），整串拼起来中间会多出一个
 * 分隔符而漏召回；反过来把**全部**文字无缝拼成一串又会把「用户」+「线程」这种
 * 不同位置的碎片误判成「用户线程」。所以按**连续片段**匹配：从每个 text 起往后累加，
 * 累加到够长就停——既认跨越相邻 `<text>` 的拆字，也不会跨段落乱拼。
 */
export function labelRecall(labels: string[], texts: string[]): LabelRecall {
  const list = labels.map((s) => s.trim()).filter(Boolean)
  const missing = list.filter((l) => !containsAcrossTexts(l.replace(/\s+/g, ''), texts))
  return { total: list.length, matched: list.length - missing.length, missing }
}

/** 目标串是否出现在「某个 text 本身」或「若干个相邻 text 的拼接」里。 */
function containsAcrossTexts(target: string, texts: string[]): boolean {
  if (!target) return true
  for (let i = 0; i < texts.length; i++) {
    let acc = ''
    for (let j = i; j < texts.length && acc.length < target.length + 8; j++) {
      acc += (texts[j] ?? '').replace(/\s+/g, '')
      if (acc.includes(target)) return true
    }
  }
  return false
}

/** 读 PNG 的宽高（IHDR 固定在第 16..24 字节，大端）。项目里没有图像库，够用就行。 */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null
  if (buf.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/** 把 SVG 渲染成 PNG（走真实浏览器，与网页 iframe 同一套主题 CSS）。 */
export async function renderSvgToPng(
  svg: string,
  opts: { png: string; theme: VizTheme; width: number; scale?: number },
): Promise<{ ms: number }> {
  const t0 = Date.now()
  const page = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>` +
    `html,body{margin:0;padding:0}` +
    `#wrap{padding:16px}` +
    `#wrap svg{display:block;width:100%;height:auto}` +
    `</style></head><body><div id="wrap">${svg}</div></body></html>`
  const html = buildVizSrcdoc(page, opts.theme)

  const puppeteer = await import('puppeteer-core')
  const browser = await puppeteer.default.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none'],
  })
  try {
    const p = await browser.newPage()
    await p.setViewport({ width: opts.width + 32, height: 600, deviceScaleFactor: opts.scale ?? 2 })
    await p.setContent(html, { waitUntil: 'load', timeout: 60_000 })
    await p.evaluateHandle('document.fonts.ready')
    const el = await p.$('#wrap')
    if (!el) throw new Error('渲染页里找不到 #wrap')
    await mkdir(dirname(opts.png), { recursive: true })
    await el.screenshot({ path: opts.png as `${string}.png` })
  } finally {
    await browser.close()
  }
  return { ms: Date.now() - t0 }
}

export interface RedrawOptions {
  /** 参考图（裁剪后的插图 PNG）。 */
  png: string
  /** `scene`：模型出场景图 JSON、代码画 SVG（默认，快且不会画出坏 SVG）；
   *  `svg`：模型直接写 SVG（实测 glm-5.3-flash 会超 290s 请求上限，留作对照）。 */
  mode?: 'scene' | 'svg'
  /** 图注 / 画面描述（vision-clean 的 ⟦图N：…⟧ 直接可用）。 */
  caption?: string
  /** 必须出现的文字。 */
  labels?: string[]
  /** 输出前缀：会写 `<prefix>.svg` / `<prefix>.light.png` / `<prefix>.dark.png` / `<prefix>.json`。 */
  out: string
  theme?: 'light' | 'dark' | 'both'
  width?: number
  cfg?: LLMConfig
  maxTokens?: number
  /**
   * 思维链档位。默认 `low`：实测同一张图同一提示，
   * `default` 77s 把 1200 tokens 全烧在 reasoning 上、正文 0 字；
   * `low` **25s 就吐出完整 JSON**（reasoning 只有 7 字）。
   * 这是本方案能在 290s 请求上限内跑通的唯一原因。
   */
  reasoningEffort?: 'low' | 'medium' | 'high'
  timeoutMs?: number
  force?: boolean
  cacheDir?: string
  log?: (msg: string) => void
}

export interface RedrawResult {
  ok: boolean
  mode: 'scene' | 'svg'
  svg: string
  raw: string
  ms: number
  cached: boolean
  audit: SvgAudit
  labels: LabelRecall
  renders: string[]
  problems: string[]
}

/** 默认缓存目录：跟着仓库根走（不随 cwd 漂移，与解析缓存同口径）。 */
export function defaultRedrawCacheDir(): string {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return join(dir, '.cache', 'figure-redraw')
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return join(process.cwd(), '.cache', 'figure-redraw')
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

/** 主流程：读图 → （缓存未命中则）调模型 → 硬校验 → 渲染两套主题。 */
export async function redrawFigure(opts: RedrawOptions): Promise<RedrawResult> {
  const log = opts.log ?? (() => {})
  const cfg = opts.cfg ?? loadVisionConfig()
  const mode = opts.mode ?? 'scene'
  const width = opts.width ?? REDRAW_CANVAS_W
  const buf = readFileSync(opts.png)
  const size = pngSize(buf)
  if (!size) throw new Error(`读不出图片尺寸（不是 PNG？）：${opts.png}`)
  const { h } = sceneCanvas(size.width, size.height, width)

  const ext = opts.png.slice(opts.png.lastIndexOf('.')).toLowerCase()
  const dataUrl = `data:${MIME[ext] ?? 'image/png'};base64,${buf.toString('base64')}`

  const labelLine = (opts.labels ?? []).filter(Boolean).join('、')
  const userText =
    mode === 'scene'
      ? scenePrompt({ w: width, h }, opts.caption, opts.labels)
      : `【参考图】尺寸 ${size.width}×${size.height}，请按 viewBox="0 0 ${width} ${h}" 重画。\n` +
        (opts.caption ? `【这幅图画的是什么】${opts.caption}\n` : '') +
        (labelLine ? `【必须出现的文字】${labelLine}\n` : '') +
        `只输出 SVG。`

  // 预算必须进 key：实测同一张图 3500 tokens 拿到半截 JSON、9000 才完整，
  // 若 key 不含预算，调大预算后会「缓存命中」到那份被截断的输出，看起来像模型不行。
  const key = createHash('sha256')
    .update(
      `${REDRAW_VERSION}|${FIGURE_SCENE_VERSION}|${mode}|${cfg.model}|${width}|` +
        `${opts.maxTokens ?? 16384}|${opts.reasoningEffort ?? 'low'}|${opts.caption ?? ''}|${labelLine}|`,
    )
    .update(buf)
    .digest('hex')
  const cacheDir = opts.cacheDir ?? defaultRedrawCacheDir()
  const cachePath = join(cacheDir, `${key}.json`)

  let raw = ''
  let ms = 0
  let cached = false
  if (!opts.force && existsSync(cachePath)) {
    const hit = JSON.parse(readFileSync(cachePath, 'utf8')) as { raw?: string; ms?: number }
    if (hit.raw) {
      raw = hit.raw
      ms = hit.ms ?? 0
      cached = true
      log(`缓存命中 ${cachePath}`)
    }
  }
  if (!raw) {
    const messages: ChatMessage[] = [
      { role: 'system', content: mode === 'scene' ? '只输出 JSON。' : REDRAW_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ]
    const t0 = Date.now()
    const res = await withTransientRetry(
      () =>
        chatDetailed(cfg, messages, {
          temperature: 0,
          maxTokens: opts.maxTokens ?? 16384,
          timeoutMs: opts.timeoutMs ?? 300_000,
          extraBody: { reasoning_effort: opts.reasoningEffort ?? 'low' },
        }),
      {
        onRetry: ({ attempt, kind, error, delayMs }) =>
          log(
            `瞬时失败(${kind}) 第 ${attempt} 次，${delayMs}ms 后重试：` +
              `${error instanceof Error ? error.message.slice(0, 120) : String(error)}`,
          ),
      },
    )
    ms = Date.now() - t0
    raw = res.content ?? ''
    if (!raw.trim()) {
      throw new Error(`模型没有返回内容（finish_reason=${res.finish_reason}，可能是推理预算被吃光）`)
    }
    await mkdir(cacheDir, { recursive: true })
    await writeFile(cachePath, JSON.stringify({ raw, ms, model: cfg.model, mode, at: new Date().toISOString() }), 'utf8')
  }

  // 两种模式的产物都归一到「一份自包含 SVG」以后再走同一套校验与渲染：
  // scene 模式的 SVG 由代码生成（天然合规），但它仍要过一遍 svgAudit——
  // 「代码生成的就不会错」这个假设一旦破了，坏掉的是整批图，不是一张。
  const problems: string[] = []
  let svg = ''
  let sceneProblems: string[] = []
  let texts: string[] = []
  if (mode === 'scene') {
    try {
      const parsed = parseFigureScene(raw, { w: width, h })
      sceneProblems = [...sceneAudit(parsed.scene), ...parsed.problems.map((p) => `第 ${p.index} 个图元：${p.message}`)]
      svg = renderSceneSvg(parsed.scene)
      texts = sceneTexts(parsed.scene)
    } catch (e) {
      // 预算不足时最常见的形态就是 JSON 半截：这时要**明确说出**是截断，
      // 而不是让 JSON.parse 的 SyntaxError 冒到调用方（那看起来像代码 bug）。
      const sample = raw.trim()
      const balanced = (sample.match(/\{/g) ?? []).length === (sample.match(/\}/g) ?? []).length
      sceneProblems = [
        `${e instanceof Error ? e.message : String(e)}` +
          (balanced ? '' : '（花括号不配对：输出被 token 预算截断，把 maxTokens 调大或拆小图）'),
      ]
    }
  } else {
    svg = extractSvg(raw)
  }
  // 解析就失败时 svg 是空串，再跑 svgAudit 只会多出「不是以 <svg 开头」这类噪音，
  // 真正的原因（JSON 截断 / 图元非法）已经记在 sceneProblems 里了。
  const audit: SvgAudit = svg
    ? svgAudit(svg)
    : { ok: false, problems: [], texts: [], bytes: 0 }
  texts = texts.length ? texts : audit.texts
  const labels = labelRecall(opts.labels ?? [], texts)
  problems.push(...sceneProblems, ...audit.problems)
  if (labels.total > 0 && labels.matched < labels.total) {
    problems.push(`漏字 ${labels.total - labels.matched}/${labels.total}：${labels.missing.join('、')}`)
  }
  // 比例偏差过大通常意味着它把子图堆成了竖排（结构变了），提示人工复核。
  const vbNums = (audit.viewBox ?? '').trim().split(/[\s,]+/).map(Number)
  const [, , vbW = 0, vbH = 0] = vbNums
  if (mode === 'svg' && vbNums.length === 4 && vbW > 0 && vbH > 0) {
    const want = h / width
    const got = vbH / vbW
    if (Math.abs(got - want) / want > 0.2) {
      problems.push(`画布比例偏差大：原图 ${want.toFixed(2)} vs 输出 ${got.toFixed(2)}（子图可能被重排）`)
    }
  }

  const out = resolve(opts.out)
  await mkdir(dirname(out), { recursive: true })
  await writeFile(`${out}.svg`, svg, 'utf8')
  if (mode === 'scene') await writeFile(`${out}.scene.json`, raw, 'utf8')

  const renders: string[] = []
  const fatal = !audit.ok || (mode === 'scene' && sceneProblems.length > 0)
  if (!fatal) {
    const themes: VizTheme[] = opts.theme === 'light' ? ['light'] : opts.theme === 'dark' ? ['dark'] : ['light', 'dark']
    for (const t of themes) {
      const png = `${out}.${t}.png`
      await renderSvgToPng(svg, { png, theme: t, width })
      renders.push(png)
      log(`已渲染 ${png}`)
    }
  } else {
    log('硬校验未通过，跳过渲染（把原始输出留在 .raw.txt 便于看模型到底写了什么）')
    await writeFile(`${out}.raw.txt`, raw, 'utf8')
  }

  const result: RedrawResult = {
    ok: !fatal && (labels.total === 0 || labels.matched === labels.total),
    mode,
    svg,
    raw,
    ms,
    cached,
    audit,
    labels,
    renders,
    problems,
  }
  await writeFile(
    `${out}.json`,
    JSON.stringify(
      {
        ok: result.ok,
        mode,
        model: cfg.model,
        ms,
        cached,
        bytes: audit.bytes,
        viewBox: audit.viewBox,
        texts: audit.texts.length,
        labels,
        problems,
        renders,
        source: opts.png,
        caption: opts.caption ?? '',
      },
      null,
      2,
    ),
    'utf8',
  )
  return result
}

/** 从模型输出里截出 `<svg …>…</svg>`：围栏、前言、后记一律丢掉。 */
export function extractSvg(raw: string): string {
  const s = (raw ?? '').replace(/^\uFEFF/, '')
  const start = s.search(/<svg[\s>]/i)
  if (start < 0) return s.trim()
  const end = s.toLowerCase().lastIndexOf('</svg>')
  if (end < 0) return s.slice(start).trim()
  return s.slice(start, end + '</svg>'.length).trim()
}

// ───────────────────────────────────────────────────────────────────────────
// CLI
// ───────────────────────────────────────────────────────────────────────────

interface CliArgs {
  png?: string
  caption?: string
  labels: string[]
  out?: string
  mode: 'scene' | 'svg'
  theme: 'light' | 'dark' | 'both'
  width?: number
  maxTokens?: number
  force: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const get = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const theme = (get('theme') ?? 'both') as CliArgs['theme']
  return {
    ...(get('png') ? { png: get('png') } : {}),
    ...(get('caption') ? { caption: get('caption') } : {}),
    labels: (get('labels') ?? '')
      .split(/[,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    ...(get('out') ? { out: get('out') } : {}),
    mode: get('mode') === 'svg' ? 'svg' : 'scene',
    theme: theme === 'light' || theme === 'dark' ? theme : 'both',
    ...(get('width') ? { width: Number(get('width')) } : {}),
    ...(get('max-tokens') ? { maxTokens: Number(get('max-tokens')) } : {}),
    force: argv.includes('--force'),
  }
}

const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/scripts/figure-redraw.ts')
if (isMain) {
  process.loadEnvFile(resolve('.env'))
  const a = parseArgs(process.argv.slice(2))
  if (!a.png || !a.out) {
    console.error(
      '用法：npx tsx scripts/figure-redraw.ts --png <裁图.png> --out <前缀> [--mode scene|svg] ' +
        '[--caption …] [--labels a,b,c]',
    )
    process.exit(2)
  }
  const r = await redrawFigure({
    png: resolve(a.png),
    out: a.out,
    mode: a.mode,
    ...(a.caption ? { caption: a.caption } : {}),
    labels: a.labels,
    theme: a.theme,
    ...(a.width ? { width: a.width } : {}),
    ...(a.maxTokens ? { maxTokens: a.maxTokens } : {}),
    force: a.force,
    log: (m) => console.log(m),
  })
  console.log(
    `\n${r.ok ? '✅ 通过' : '❌ 未通过'}｜${r.mode}｜${(r.audit.bytes / 1024).toFixed(1)} KB｜` +
      `viewBox ${r.audit.viewBox ?? '(缺)'}｜text ${r.audit.texts.length} 个｜` +
      `标签 ${r.labels.matched}/${r.labels.total}｜${r.cached ? '缓存' : `${(r.ms / 1000).toFixed(1)}s`}`,
  )
  if (r.problems.length) console.log(`问题：\n- ${r.problems.join('\n- ')}`)
  if (r.renders.length) console.log(`渲染：${r.renders.join('  ')}`)
  process.exit(r.ok ? 0 : 1)
}
