// 视觉解析（R38）：页面图片 → 逐字文本
//
// 与 `ocr.ts`（RapidOCR）的分工：
//   · RapidOCR：离线、5–8s/页、conf 0.86，**公式必错**（上下标靠字形猜）；
//   · 视觉模型：在线、30–50s/页，实测公式与上下标能还原（见 docs/15 §四）。
// 所以这不是替代关系：批量教材走 RapidOCR + 人工兜底，公式密集的卷子走视觉。
//
// 三条约定（与 ocr.ts 同构，因为踩过的坑是同一批）：
//   1. **引擎缺失不是崩溃**：抛 VisionError 由 parseFile 决定降级还是失败。
//   2. **页级缓存 + 断点续跑**：318 页要跑 2 小时，中断必须能续。
//   3. **空转写是失败**：某页返回空串 → 记 failed，绝不当成「这页没内容」。
//
// 为什么另起一个文件而不是塞进 ocr.ts：两者的失败语义、缓存粒度、并发模型都不同
// （OCR 是单进程侧车内部并发，视觉是 HTTP 并发 + 限流），混在一个文件里改 A 会碰 B。

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, extname, join, resolve } from 'node:path'

import { chatDetailed, loadVisionConfig, type ChatMessage, type LLMConfig } from '../llm/client.js'
import { repairJsonText } from '../llm/json-repair.js'
import { runProcess } from './ocr.js'

/**
 * 单页结构化转写（R44）。
 *
 * 为什么从「返回一段 Markdown」改成 JSON：纯文本把**页面边界的语义信息**丢掉了。
 * 一道题跨页时，上一页的转录看着是完整的（字都在），下游无从判断「这句话还有下半句」；
 * 图里的内容更是只能靠模型顺手描述，描述漏了没有任何痕迹可查。
 * 所以让模型除了正文还要交代四件事：图/表清单、跨页续接、看不清处、其它异常。
 */
export interface PageTranscript {
  /** 逐字转录正文（Markdown）。图/表在**出现的位置**内联为 `⟦图1.3：…⟧` */
  text: string
  /** 图 / 表清单——文字层永远拿不到的东西，必须能从这里数出来 */
  figures: Array<{ label: string; desc: string }>
  /** 本页开头是上一页未完的内容（半句话 / 题目只剩选项 / 公式没写完） */
  starts_mid_content: boolean
  /** 本页末尾内容未完，续到下一页 */
  continues_to_next: boolean
  /** `⟦?⟧` 处数：看不清的符号，没猜 */
  unsure: number
  /** 需要人看的其它异常：缺页、严重污损、大片空白、疑似漏页 */
  notes: string
}

export interface VisionOcrPage {
  page: number
  text: string
  chars: number
  ms: number
  warnings: string[]
  /** true = 来自页级缓存，本次未真跑 */
  cached?: boolean
  /** 结构化转写结果。来自缓存的老格式（纯 Markdown）没有这一项 */
  transcript?: PageTranscript
}

export interface VisionOcrResult {
  engine: string
  dpi: number
  pages: VisionOcrPage[]
  pages_failed: number
  ms: number
  pages_cached: number
}

export interface VisionOcrOptions {
  /** 只转写这些页（1-based）。省略 = 全部 */
  pages?: number[]
  /** 渲染 dpi，默认 200。实测 200 足以让模型读对上下标与积分限，300 只是把 token 翻倍 */
  dpi?: number
  /** 页级缓存目录。**必须给**，否则每次重跑都要重新付费 */
  cacheDir?: string
  cfg?: LLMConfig
  /** 并发页数，默认 2（每家 API 的限流不同，2 是实测不触发 429 的上限） */
  concurrency?: number
  /** 忽略页缓存 */
  force?: boolean
  python?: string
  /** 单页转写的请求超时。默认 300s（AKG_VISION_TIMEOUT_MS）：视觉比文本慢一个量级，见 DEFAULT_VISION_TIMEOUT_MS */
  timeoutMs?: number
  /**
   * 原文本层（PDF 自带或上一轮 OCR 的结果），按页取。
   *
   * 为什么要跟图片一起发（R44）：**有文本层不等于没有图**——坐标图、拓扑图、表格
   * 在文本层里就是一片空白，只喂文字等于把图里的信息全丢了。反过来也不行：文本层
   * 是坏 OCR 的产物（`10°m/s`、`仅IⅡI`），照抄就是把错字固化。
   * 所以两个都给，并在提示词里把主次说死：**内容以图片为准，文本层只用来定位**。
   */
  nativeText?: (page: number) => string | undefined
  /** 单次转写的输出预算。默认 16384（AKG_VISION_MAX_TOKENS 可调） */
  maxTokens?: number
}

/** 视觉执行器的形状。`parseFile` 允许注入替代实现（测试用假视觉），生产默认 `visionOcr`。 */
export type VisionRunner = (filePath: string, opts: VisionOcrOptions) => Promise<VisionOcrResult>

export type VisionErrorCode = 'ENGINE_MISSING' | 'SCRIPT_MISSING' | 'RENDER_FAILED' | 'RENDER_BAD_OUTPUT' | 'NO_API_KEY'

export class VisionError extends Error {
  constructor(
    message: string,
    readonly code: VisionErrorCode,
  ) {
    super(message)
    this.name = 'VisionError'
  }
}

/**
 * 转写提示词（R44：结构化输出版）。
 *
 * 这份 prompt 是实测出来的，几条都不能松：
 *  · 不写「纠正错误」→ 否则模型会把 `ln 29` 改成 `ln 2`（它觉得更合理）；
 *  · 不写「排版美化」→ 否则公式会被重排成它自己习惯的写法；
 *  · 保留 `⟦?⟧` 占位 → 看不清就留标记，让下游能数出「有几处没把握」；
 *  · **必须输出 JSON**（不是「一段 Markdown」）：正文之外要交代图、跨页、存疑三件事，
 *    这三件事用纯文本表达时模型会说废话（「本页内容接上页」写在正文里就成了正文的一部分），
 *    放进字段才是可机器校验的。
 *
 * 关于"文字和图片一起给"：文本层是**参考**，不是底稿。提示词里把主次写死，
 * 否则模型会偷懒照抄文本层——那还不如不做（文本层就是坏 OCR 的产物）。
 */
export const TRANSCRIBE_PROMPT = `你是文档 OCR 引擎。看**页面图片**，把这一页逐字转录出来，并用 JSON 回答。

只输出一个 JSON 对象，不要代码块、不要解释文字。字段：
{
  "text": "逐字转录的正文（Markdown）",
  "figures": [{"label": "图1.3", "desc": "画面内容"}],
  "starts_mid_content": false,
  "continues_to_next": false,
  "unsure": 0,
  "notes": ""
}

铁律：
1. 只转录，不解题、不补充、不改写、不润色、不纠正你认为的错误。
2. 数学公式用 LaTeX：行内 $...$，独立成行用 $$...$$。上下标、分式、积分限、极限、希腊字母一律按图还原。
3. 题号（一、、(1)、(2)）与题面文字原样保留，一个字都不要改。
4. 看不清的符号写成 ⟦?⟧，不要猜、不要用「应该是」补全；有几处就在 unsure 里写几。
5. 页眉、页脚、水印、页码照实转录。
6. 填空横线保留为 ______。
7. 图、表、坐标图、拓扑图、时序图：在 text 里它出现的位置插一行 ⟦图1.3：画面内容⟧，并在 figures 里重复列出。
   desc 要写清从图里能读出的数据与结构（坐标、节点、方向、数值），**不要**写「如图所示」这类空话。
   图里没有的信息不要补。
8. 跨页判定（只描述页面边界处的语义完整性，不改变 text 的逐字内容——两端都要照实转录）：
   starts_mid_content = true 的情形：本页开头是上一页没说完的内容——半句话、
     题目只剩选项或解析、公式/表格没写完、编号从中间开始（本页不是新的一节，
     第一题却是 06 这种中间编号）。
   continues_to_next = true 的情形：本页末尾内容未完——最后一行话没说完、
     最后一道题的选项或解析没完、表格有续表、**习题/答案的编号序列在页尾仍在继续**
     （本页最后一道是 05，而这一节显然不止 5 道题，就是未完）。
   拿不准就写 true：**漏报会让内容静默缺失且无从发现，多报只是让人多看一眼。**
9. notes：其它需要人看的异常（页面缺失、严重污损、大片空白、疑似漏页）。没有就写空字符串。

关于附带的文本层（如果有）：
· 它**只**用来帮你确认版面顺序、页码、图注位置；
· 一切内容以图片为准，图里没有的字一个都不要写上去，文本层里的错字也不要跟着错。`

/**
 * 结构化转写的协议版本。
 *
 * 进了**页缓存的校验**：老缓存是纯 Markdown（v1），取出来没有跨页/图清单字段，
 * 让它们冒充 v2 的结果会让「模型说这页没图」变成一句无法证伪的话。
 * 改提示词或字段含义就 +1，旧缓存自动失效重跑。
 */
export const TRANSCRIPT_VERSION = 2

/** 缺失字段的兜底：模型漏字段是常态，缺了就按「没有异常」处理，但 text 缺失是硬失败。 */
export const EMPTY_TRANSCRIPT: PageTranscript = {
  text: '',
  figures: [],
  starts_mid_content: false,
  continues_to_next: false,
  unsure: 0,
  notes: '',
}

function asBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') return /^(true|1|yes|是)$/i.test(v.trim())
  return false
}

function asCount(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').trim())
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * 解析单页的结构化转写。
 *
 * 走 `repairJsonText` 而不是裸 `JSON.parse`：模型写 LaTeX 时不转义反斜杠（`\frac`），
 * 直接 parse 会炸（见 json-repair 的注释）。正文里的换行要靠它保住。
 *
 * 失败语义：**text 为空 = 解析失败**，抛错让调用方当成该页转写失败。
 * 其余字段缺失只降级（该页没有图、没有跨页），不牵连正文。
 */
export function parseTranscript(raw: string): PageTranscript {
  const text0 = (raw ?? '').trim()
  if (!text0) throw new Error('转写为空')
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(repairJsonText(text0)) as Record<string, unknown>
  } catch (e) {
    // 模型偶尔把 JSON 裹在散文里；repairJsonText 已经取了首尾花括号，还失败就是真坏了
    throw new Error(`结构化转写解析失败：${(e as Error).message}（前 120 字：${text0.slice(0, 120)}）`)
  }
  const text = typeof obj.text === 'string' ? obj.text : ''
  if (!text.trim()) throw new Error('结构化转写里 text 为空')
  const figures = Array.isArray(obj.figures)
    ? obj.figures.flatMap((f) => {
        if (typeof f === 'string') return f.trim() ? [{ label: '', desc: f.trim() }] : []
        const o = f as Record<string, unknown>
        const desc = typeof o?.desc === 'string' ? o.desc.trim() : ''
        if (!desc) return []
        return [{ label: typeof o?.label === 'string' ? o.label.trim() : '', desc }]
      })
    : []
  // 正文里 ⟦?⟧ 的处数**以正文为准**：模型填的 unsure 常常是它自己估的，数出来的才是真的
  const counted = (text.match(/⟦\?⟧/g) ?? []).length
  return {
    text,
    figures,
    starts_mid_content: asBool(obj.starts_mid_content),
    continues_to_next: asBool(obj.continues_to_next),
    unsure: Math.max(counted, asCount(obj.unsure)),
    notes: typeof obj.notes === 'string' ? obj.notes.trim() : '',
  }
}

/** 页面图片的 media type（只认这三种，别的直接报错，不去猜） */
const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

/** 渲染侧车脚本位置：env 覆盖 → cwd → 模块目录逐级向上（与 ocr.ts::resolveScript 同规矩） */
export function resolveRenderScript(): string | null {
  const fromEnv = process.env.AKG_RENDER_SCRIPT
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null
  const rel = join('scripts', 'ocr', 'render_pdf.py')
  const direct = join(process.cwd(), rel)
  if (existsSync(direct)) return direct
  let dir = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  for (let i = 0; i < 6; i++) {
    const p = join(dir, rel)
    if (existsSync(p)) return p
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

const pyCache = new Map<string, { ok: boolean; reason?: string }>()

/**
 * 探测 python 有没有 PyMuPDF。
 *
 * 与 `ocr.ts::probePython`（查 rapidocr）刻意分开：两个引擎的可选依赖不同，
 * 合成一个探测会让「装了 PyMuPDF 但没装 RapidOCR」的机器被判成两个都用不了。
 */
export async function probeRenderPython(python: string): Promise<{ ok: boolean; reason?: string }> {
  const hit = pyCache.get(python)
  if (hit) return hit
  const r = await runProcess(python, ['-c', 'import pymupdf; print(pymupdf.__version__)'], { timeoutMs: 30_000 })
  const res = r.code === 0 ? { ok: true } : { ok: false, reason: (r.stderr || r.stdout).trim().slice(-300) || `exit ${r.code}` }
  pyCache.set(python, res)
  return res
}

/** 依次尝试 env 指定 → python → python3 → py。全不可用返回 null。 */
export async function resolveRenderPython(explicit?: string): Promise<string | null> {
  const candidates = [explicit, process.env.AKG_OCR_PYTHON, 'python', 'python3', 'py'].filter(
    (x): x is string => typeof x === 'string' && x.trim() !== '',
  )
  const seen = new Set<string>()
  for (const c of candidates) {
    if (seen.has(c)) continue
    seen.add(c)
    if ((await probeRenderPython(c)).ok) return c
  }
  return null
}

function parseStdoutJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line?.startsWith('{')) continue
    try {
      return JSON.parse(line) as Record<string, unknown>
    } catch {
      // 继续往上找
    }
  }
  return null
}

interface RenderedPage {
  page: number
  path: string
  error?: string
}

/** 待转录的页 = 渲染结果 + 文本层（原文与其指纹：指纹进缓存键，原文进提示词） */
interface TodoPage extends RenderedPage {
  nativeKey: string
  nativeRaw?: string
}

/** 渲染指定页为 PNG。单页失败不抛，记 error 由调用方降级成 warning。
 *  导出给 `vision-clean.ts` 复用：清洗链路与 OCR 链路看的是同一批页面图片。 */
export async function renderPages(
  filePath: string,
  pages: number[] | undefined,
  dpi: number,
  outDir: string,
  python: string,
  force: boolean,
): Promise<{ engine: string; pages: RenderedPage[]; ms: number }> {
  const script = resolveRenderScript()
  if (!script) throw new VisionError('找不到渲染侧车 scripts/ocr/render_pdf.py（可用 AKG_RENDER_SCRIPT 指定）', 'SCRIPT_MISSING')
  await mkdir(outDir, { recursive: true })
  const args = [script, '--pdf', resolve(filePath), '--out-dir', resolve(outDir), '--dpi', String(dpi)]
  if (pages?.length) args.push('--pages', pages.join(','))
  if (force) args.push('--force')

  const r = await runProcess(python, args, { timeoutMs: 10 * 60 * 1000 })
  const out = parseStdoutJson(r.stdout)
  if (!out) {
    throw new VisionError(
      `渲染侧车无有效输出（exit=${r.code}）：${(r.stderr || r.stdout).trim().slice(-400) || '无任何输出'}`,
      'RENDER_BAD_OUTPUT',
    )
  }
  if (typeof out.error === 'string' && !Array.isArray(out.pages)) {
    throw new VisionError(out.error, 'RENDER_FAILED')
  }
  return {
    engine: String(out.engine ?? 'pymupdf/?'),
    pages: ((out.pages as RenderedPage[]) ?? []).map((p) => ({
      page: Number(p.page),
      path: String(p.path ?? ''),
      ...(p.error ? { error: String(p.error) } : {}),
    })),
    ms: Number(out.ms ?? 0),
  }
}

interface PageCacheFile {
  text: string
  model: string
  dpi: number
  ms: number
  /** 结构化协议版本。缺失 = v1（纯 Markdown），须重跑才能拿到图/跨页信息 */
  v?: number
  /** 文本层指纹。文本层换了（换 OCR 引擎、换 PDF）就该重跑 */
  native?: string
  transcript?: PageTranscript
}

/** 文本层指纹：只留前 8 位，够区分「换没换」就行，不占缓存体积 */
function nativeHash(s: string | undefined): string {
  if (!s) return '-'
  return createHash('sha1').update(s).digest('hex').slice(0, 8)
}

function pageCachePath(cacheDir: string, page: number): string {
  return join(cacheDir, `p${String(page).padStart(4, '0')}.json`)
}

/**
 * 缓存必须同时匹配模型、dpi、协议版本、文本层指纹。
 *
 * 换模型/清晰度重跑，旧结果不能冒充新的；提示词改成结构化之后（v1→v2）老缓存
 * 更不能复用——它们只是正文，**没有图清单和跨页标记**，让它们顶上去等于
 * 「模型说这页没图」，而真相是「这次根本没问」。
 */
async function readPageCache(
  cacheDir: string,
  page: number,
  model: string,
  dpi: number,
  native: string,
): Promise<PageCacheFile | null> {
  try {
    const raw = JSON.parse(await readFile(pageCachePath(cacheDir, page), 'utf8')) as PageCacheFile
    if (raw?.model !== model || raw?.dpi !== dpi) return null
    if ((raw.v ?? 1) !== TRANSCRIPT_VERSION) return null
    if ((raw.native ?? '-') !== native) return null
    if (typeof raw.text !== 'string' || !raw.text.trim()) return null
    return raw
  } catch {
    return null
  }
}

export async function dataUrlOf(path: string): Promise<string> {
  const mime = MIME[extname(path).toLowerCase()]
  if (!mime) throw new VisionError(`不支持的图片格式：${extname(path)}`, 'RENDER_FAILED')
  const buf = await readFile(path)
  return `data:${mime};base64,${buf.toString('base64')}`
}

/** 去掉模型偶尔加上的 ```latex 包裹（它不影响内容，但会污染下游的题号识别） */
function stripFence(text: string): string {
  const t = text.trim()
  const m = t.match(/^```[a-zA-Z]*\s*\n([\s\S]*?)\n```$/)
  return m?.[1]?.trim() ?? t
}

/**
 * 单次转写的输出预算。
 *
 * 4096 的教训（R38 实测第 35 页）：**推理模型把预算吃在思维链上**，页面内容多
 * （正文 + 整节习题 + 图）时还没开始写正文就耗尽 —— 表现为 `finish_reason=length`
 * 且 content 为空，看起来像「这页没内容」，实际是截断。8192 仍不够，默认给到 16384。
 * JSON 结构本身还要占几百 token（字段名 + figures 数组），所以结构化之后预算必须再加。
 */
export const DEFAULT_VISION_MAX_TOKENS = Number(process.env.AKG_VISION_MAX_TOKENS ?? 16384)

/**
 * 视觉单页的请求超时（默认 300s，AKG_VISION_TIMEOUT_MS 可调）。
 *
 * 不用全局 `LLM_TIMEOUT_MS`（180s）：那个值是按「抽题 / 挂知识点」这类纯文本调用定的，
 * 而视觉一页就是 30–50s，**内容越多的页越慢**——正文 + 整节习题 + 图的页（实测第 35 页）
 * 180s 必超时。拿文本调用的超时卡视觉，等于精准地放弃掉所有最需要视觉的页。
 */
/**
 * 单页视觉转录的超时预算。
 *
 * 默认 600s（原为 300s）。一页密排整页扫描图输出可达数千 token，实测常在 200s 上下，
 * 300s 的预算是卡着线过的——碰上整页图表或公式页就会正正好超时，而这类页恰恰最需要转录。
 *
 * 之所以敢放宽：`longLivedDispatcher()`（llm/client.ts）已用 undici 的 Agent 把
 * `headersTimeout` 抬到 900s。在此之前这条线是**硬顶**——Node 内置 fetch 的 undici
 * 自己有 300s `headersTimeout`，独立于 AbortSignal 且先到者胜，所以把预算设到 300s 以上
 * 只会拿到 `fetch failed（UND_ERR_HEADERS_TIMEOUT）`，看着像断网。上限解开后，
 * 这里设多少就真能等多少，超时也会如实报成 `LLM_TIMEOUT`。
 */
export const DEFAULT_VISION_TIMEOUT_MS = Number(process.env.AKG_VISION_TIMEOUT_MS ?? 600_000)

/**
 * 预算不足时的精简指令。
 *
 * 为什么不直接把预算翻倍了事：翻倍要 3 分钟一页，且**推理模型可能再吃一遍**。
 * 而真正能省下来的是版面噪声（页眉页脚、重复空行、图的细节描述）——
 * 正文、题号、选项、公式一个字都不能省，所以这里逐条点名不许省。
 */
const BUDGET_RETRY_HINT = `补充要求：上一次输出超出了长度预算被截断。这次**必须控制在预算内**：
· 省略页眉、页脚、页码、水印；连续空行压成一行；
· figures 的 desc 压到一句话，只保留能读出的关键数据与结构；
· **但**正文、题号、选项、公式、图注位置一个字都不能省——宁可少描述图，也不能少抄一个题号。`

/**
 * 单页转写（结构化）。
 *
 * 两轮策略：
 *   第一轮按正常提示词；只有**判定为截断**才进第二轮（加大预算 + 精简指令）。
 *   网络/解析类失败在同一轮内重试一次——视觉请求的失败大多是上游抖动，不是内容问题。
 * 每轮的第二次尝试都关掉 `response_format`：
 *   不是每家 provider 都支持「看图 + json_object」，400 时降级成普通模式靠提示词约束，
 *   总比整页失败强（`parseTranscript` 自己会剥围栏与散文）。
 */
async function transcribeOne(
  cfg: LLMConfig,
  imagePath: string,
  page: number,
  opts: { native?: string; maxTokens?: number; timeoutMs?: number } = {},
): Promise<{ transcript: PageTranscript; text: string; ms: number; warnings: string[] }> {
  const t0 = Date.now()
  const url = await dataUrlOf(imagePath)
  const budget = opts.maxTokens ?? DEFAULT_VISION_MAX_TOKENS
  const userText = opts.native?.trim()
    ? `逐字转录第 ${page} 页。\n\n【文本层（仅供定位，可能有错，一切以图片为准）】\n${opts.native.trim()}`
    : `逐字转录第 ${page} 页。（这一页没有可用的文本层，全部内容请从图片读取。）`

  let lastErr: Error | null = null
  let truncated = false

  for (let round = 0; round < 2; round++) {
    const maxTokens = round === 0 ? budget : budget + 8192
    const system = round === 0 ? TRANSCRIBE_PROMPT : `${TRANSCRIBE_PROMPT}\n\n${BUDGET_RETRY_HINT}`
    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url } }] },
    ]

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        // temperature=0：同一页反复转写必须给出同一份文本，否则页缓存与
        // 「这份文件导过没有」都建立在流沙上（R38：同一页两次转写标点会变）
        const r = await chatDetailed(cfg, messages, {
          maxTokens,
          temperature: 0,
          json: attempt === 1,
          timeoutMs: opts.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS,
        })
        if (r.truncated) {
          // 截断的转写比空更坏：它看起来成功了，但后半页的题全没了。
          // 这里不记 lastErr 之外的分支——由外层决定是否进第二轮加大预算重试。
          truncated = true
          throw new Error(
            `转写超出输出预算被截断（max_tokens=${maxTokens}，finish_reason=length），该页可能只转了一半`,
          )
        }
        const transcript = parseTranscript(stripFence(r.content))
        const warnings: string[] = []
        if (transcript.unsure > 0) {
          warnings.push(`第 ${page} 页有 ${transcript.unsure} 处符号看不清（已按 ⟦?⟧ 保留，未猜测）`)
        }
        if (transcript.notes) warnings.push(`第 ${page} 页模型备注：${transcript.notes}`)
        if (round > 0) warnings.push(`第 ${page} 页首轮超出预算，已用精简模式重跑（图注已压缩）`)
        return { transcript, text: transcript.text, ms: Date.now() - t0, warnings }
      } catch (e) {
        lastErr = e as Error
        truncated = /超出输出预算|被截断/.test((e as Error).message)
        if (attempt < 2) await new Promise((r2) => setTimeout(r2, 1500))
      }
    }
    // 只有「预算不够」才值得加大预算再跑一遍；解析失败/网络错误重跑也是错的
    if (!truncated) break
  }
  throw lastErr ?? new Error('转写失败')
}

/** 视觉解析是否可用（给路由/CLI 提前提示，别让用户上传 76MB 之后才发现没配 key）。 */
export async function visionStatus(): Promise<{
  available: boolean
  model: string
  python?: string
  script?: string
  reason?: string
}> {
  const cfg = loadVisionConfig()
  const script = resolveRenderScript()
  if (!script) {
    return { available: false, model: cfg.model, reason: '找不到 scripts/ocr/render_pdf.py（可用 AKG_RENDER_SCRIPT 指定）' }
  }
  if (!cfg.apiKey || cfg.provider === 'mock') {
    return { available: false, model: cfg.model, script, reason: '没有配置视觉模型 API key（LLM_VISION_MODEL + 对应 *_API_KEY）' }
  }
  const python = await resolveRenderPython()
  if (!python) {
    return { available: false, model: cfg.model, script, reason: '没有可用的 python 渲染环境：需 pip install pymupdf' }
  }
  return { available: true, model: cfg.model, python, script }
}

/**
 * 对 PDF 指定页做视觉转写。
 *
 * 失败语义：单页失败不抛错（text='' + warnings 说明原因），
 * 只有「脚本缺失 / 渲染不可用 / 没有 API key」才抛 VisionError。
 */
export async function visionOcr(filePath: string, opts: VisionOcrOptions = {}): Promise<VisionOcrResult> {
  const cfg = opts.cfg ?? loadVisionConfig()
  if (!cfg.apiKey || cfg.provider === 'mock') {
    throw new VisionError(
      `视觉模型没有 API key（provider=${cfg.provider}）。需配 LLM_VISION_MODEL 与对应 *_API_KEY`,
      'NO_API_KEY',
    )
  }
  const python = await resolveRenderPython(opts.python)
  if (!python) {
    throw new VisionError(
      '没有可用的 python 渲染环境：需 pip install pymupdf，并用 AKG_OCR_PYTHON 指向它',
      'ENGINE_MISSING',
    )
  }

  const t0 = Date.now()
  const dpi = opts.dpi ?? 200
  const cacheDir = opts.cacheDir ?? join(process.cwd(), '.cache', 'vision', 'default')
  const outDir = join(cacheDir, 'png')

  const rendered = await renderPages(filePath, opts.pages, dpi, outDir, python, opts.force ?? false)
  const engine = `vision:${cfg.model}`

  const results = new Map<number, VisionOcrPage>()
  const todo: TodoPage[] = []

  for (const p of rendered.pages) {
    if (p.error || !p.path) {
      results.set(p.page, {
        page: p.page,
        text: '',
        chars: 0,
        ms: 0,
        warnings: [`第 ${p.page} 页渲染失败：${p.error ?? '未返回图片路径'}`],
      })
      continue
    }
    const nativeRaw = opts.nativeText?.(p.page)?.trim()
    const native = nativeHash(nativeRaw)
    if (!opts.force) {
      const hit = await readPageCache(cacheDir, p.page, cfg.model, dpi, native)
      if (hit) {
        results.set(p.page, {
          page: p.page,
          text: hit.text,
          chars: hit.text.length,
          ms: 0,
          warnings: [],
          cached: true,
          ...(hit.transcript ? { transcript: hit.transcript } : {}),
        })
        continue
      }
    }
    todo.push({ ...p, nativeKey: native, ...(nativeRaw ? { nativeRaw } : {}) })
  }

  // 并发池：视觉单页 30–50s，串行跑 318 页要 4 小时；并发 2 已经减半，
  // 再大会撞上上游 429（实测 4 并发开始出现间歇失败，重试把省下的时间又吃回去）。
  const conc = Math.max(1, Math.min(opts.concurrency ?? Number(process.env.AKG_VISION_CONCURRENCY ?? 2), todo.length || 1))
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++
      const p = todo[i]
      if (!p) return
      try {
        const r = await transcribeOne(cfg, p.path, p.page, {
          ...(p.nativeRaw ? { native: p.nativeRaw } : {}),
          ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        })
        results.set(p.page, {
          page: p.page,
          text: r.text,
          chars: r.text.length,
          ms: r.ms,
          warnings: r.warnings,
          transcript: r.transcript,
        })
        await writeFile(
          pageCachePath(cacheDir, p.page),
          JSON.stringify(
            {
              text: r.text,
              model: cfg.model,
              dpi,
              ms: r.ms,
              v: TRANSCRIPT_VERSION,
              native: p.nativeKey,
              transcript: r.transcript,
            } satisfies PageCacheFile,
            null,
            0,
          ),
          'utf8',
        )
      } catch (e) {
        results.set(p.page, {
          page: p.page,
          text: '',
          chars: 0,
          ms: 0,
          warnings: [`第 ${p.page} 页视觉转写失败：${(e as Error).message}`],
        })
      }
    }
  }
  await Promise.all(Array.from({ length: conc }, () => worker()))

  const pages = [...results.values()].sort((a, b) => a.page - b.page)
  return {
    engine,
    dpi,
    pages,
    pages_failed: pages.filter((p) => !p.text.trim()).length,
    ms: Date.now() - t0,
    pages_cached: pages.filter((p) => p.cached).length,
  }
}
