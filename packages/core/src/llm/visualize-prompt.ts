// 知识点可视化（R60）：LLM 先判「这个知识点能不能用交互 HTML 讲清楚」，能才生成。
//
// 为什么必须先判、而且判定与生成必须是**两次**调用：
//   一次调用里既让它判又让它画，模型的天平永远偏向「画」——正文已经在上下文里，
//   顺着正文写一段 HTML 是最省力的交差方式。结果是「计算机保研准备」「录取分数线
//   参照」这类纯清单 / 纯表格的知识点也被塞进一张卡片：把正文分段抄进 <p> 的
//   **假可视化**。它的害处比「没有可视化」大得多——占着位置、看着像做了工，
//   用户还要点开才发现里面什么都没变。
//   拆成两次之后，判定那一次的默认答案就是 false，而且**要求给出理由**：
//   模型必须先说出「这里可交互的对象是什么」才敢判 true。
//
// 判据的来源：库里已经手工做过的可视化（页面置换 OPT/FIFO/LRU、存储器分 Bank、
// 寄存器换名消除 WAR/WAW、Tomasulo 数据流）都是「有过程 / 有可调参数 / 有可点的
// 结构 / 有可对比的方案」；反例（分数线表、复习节奏表、纯定义）都是
// 「表格与排版已经是最好的呈现」。这套判据写进提示词，而不是留给模型自由发挥——
// 自由发挥的默认结果是「全都值得」。

import { MAX_VISUAL_HTML_BYTES } from '@atomkgraph/shared'
import { repairJsonText } from './json-repair.js'

/** 可视化的形态。只用于报告与统计，不参与渲染。 */
export const VIZ_KINDS = ['algorithm', 'structure', 'parameter', 'compare', 'geometry', 'none'] as const
export type VizKind = (typeof VIZ_KINDS)[number]

/** 生成失败的码。调用方据此决定是重试还是记一笔跳过。 */
export type VizRejectCode =
  /** 输出里没有任何 HTML 标签 */
  | 'VIZ_EMPTY'
  /** 没有脚本、没有 canvas/svg、没有可点控件——一份「假可视化」（纯 <p>/<li> 正文） */
  | 'VIZ_NO_INTERACTION'
  /** 引用了外部资源（CDN / 外链字体 / 外链图片）。前端 CSP 会把它们全部挡掉，等于白做 */
  | 'VIZ_EXTERNAL_REF'
  /** 超过 MAX_VISUAL_HTML_BYTES，写入层会**整条静默丢弃**——必须在这里就报出来 */
  | 'VIZ_TOO_LARGE'
  /** 判定返回的不是合法 JSON */
  | 'VIZ_BAD_JSON'

export class VizRejectError extends Error {
  readonly code: VizRejectCode
  constructor(code: VizRejectCode, message: string) {
    super(message)
    this.name = 'VizRejectError'
    this.code = code
  }
}

/** 判定结果。`worth` 为 false 时其余字段仅供报告。 */
export interface VizVerdict {
  worth: boolean
  kind: VizKind
  /** 为什么判这个结果（必填，模型说不出理由就不该判 true） */
  reason: string
  /** worth=true 时的做法：做什么、交互怎么设计。生成阶段会把它一起喂进去 */
  plan: string
}

/** 生成结果，直接对应 KnowledgeVisual 的字段（id 交给归一阶段补）。 */
export interface VizArtifact {
  title: string
  description: string
  height?: number
  html: string
}

// ───────────────────────────────────────────────────────────────────────────
// 提示词
// ───────────────────────────────────────────────────────────────────────────

/**
 * 判定提示词。
 *
 * 写法上一处刻意的安排：把「不该做」写在「该做」后面，并且用**反向自检**收尾。
 * 实测里模型对「给我一个理由」很敏感，对「什么不值得」不敏感——所以自检那一句
 * 必须具体到「如果里面能放的就是把正文分段塞进 <p>，那就是假可视化」。
 */
/**
 * 判定提示词。
 *
 * 写法上有三处刻意的安排，每一处都是被实测打过脸之后改的：
 *
 * 1. **不能把「默认不做」写进开头。** 最初那版开头是「你的任务不是尽可能多做，
 *    而是筛掉不该做的——绝大多数知识点都不需要交互 HTML」。在
 *    `nemotron-3.5-bolt-e4b` 上实测：8 个计算机体系结构节点只留下 1 个值得。
 *    「存储器分Bank设计」（正文给出 4 个可调量与 1330 bank 的算式，典型 parameter）
 *    被判成「纯数值计算和事实罗列」，「两级存储层次性能参数」（AMAT 公式）被判成
 *    「纯代数推导」。这不是筛得准，是把「有参数可调」和「有一堆数字」混为一谈——
 *    开头那句倾向把模型推向「能不做就不做」，然后它开始给所有东西找借口。
 *    改成「按判据如实判」，并把「不做」的理由收窄到**具体形态**。
 *
 * 2. **每一条「不该做」都要标出反例边界。** 只说「纯代数推导」时，模型会拿它去套
 *    「带公式的一切」；所以必须补一句：公式里出现「某量变、结果跟着变」的函数关系时，
 *    它是 parameter，不是纯推导。
 *
 * 3. **反向自检必须具体到可执行。** 模型对「给我一个理由」很敏感，对「什么不值得」
 *    不敏感，所以自检那句要具体到「如果里面能放的就是把正文分段塞进 <p>」。
 *    这一条是唯一能稳定拦住假可视化的，不能删。
 */
export const VIZ_JUDGE_SYSTEM_PROMPT = `你是一个「知识点可视化」的审稿人。你的任务是**按判据如实判断**：
这个知识点能不能用一份交互 HTML 讲出正文给不了的东西。能，就判 worth=true；
不能，才判 worth=false 并说清它属于下面哪一种「不该做」。不要为了省事一律判 false。

【什么样的知识点值得做交互可视化】（命中任意一条即可，判 true 时要在 plan 里写具体做法）
1. algorithm：有可执行的过程/步骤——算法在数据上一步步走（页面置换、Cache 替换、
   指令流水、寄存器换名、Booth 乘法、Dijkstra、内存分配）。可以「点下一步看状态变化」。
2. parameter：有**可调的量**与**可观察的结果**——命中率随容量/相联度变化、AMAT 随失效率变化、
   流水线加速比随级数与冲突率变化、所需 Bank 数随处理器数与每周期访存次数变化。
   判据是「改一个量，结论跟着变」，不是「正文里有数字」。
   **重要反例**：正文给出带变量的公式、并说明某量变化时结果如何变化 → 这属于 parameter，
   不属于「纯代数推导」。例如 AMAT = 命中时间 + 失效率 × 失效开销，
   就该做「拖失效率看 AMAT 曲线」。
3. structure：有结构/层次/拓扑关系——存储层次、总线与流水线各级、五层协议栈、
   网络拓扑、CPU 数据通路。可以「点一层高亮并解释」。
4. compare：有两种以上方案可对比——三种 Cache 映射、OPT vs FIFO vs LRU、
   顺序 vs 乱序、TTL vs CMOS。可以「并排跑同一串输入，看谁的结果不同」。
5. geometry：有空间/几何直觉——地址划分（标记/组号/块内偏移）、
   Tomasulo 保留站与功能部件的数据流、向量寄存器分组、Bank 交错。
   可以「点一下看这一段落在哪个字段」。

【什么样的知识点**不该**做】（命中任意一条才判 worth=false，且 reason 要指名是哪一条）
- 纯定义 / 纯术语辨析：一句话能说清，图上放不下新信息。
- 纯数值表格 / 分数线 / 名单 / 排名：表格本身就是最好的呈现，做成图只是把表换个壳。
- 纯文字清单 / 复习建议 / 经验之谈 / 报考策略：没有可计算、可交互的对象。
- 纯符号推导：**没有任何变量在变、只做恒等变形**的推导过程。
  （区分点：只把公式排版出来确实不值得做；但「某量变化 → 结果变化」是可交互的。）
- 事实罗列：一串参数、一串特性，彼此之间没有相互作用、也没有随某个量变化的趋势。
- 需要正文之外的资料才能理解的：可视化只能呈现已有信息，不能凭空补数据。

【判断顺序（照着走，别跳）】
第一步：正文里有没有「一个量变、另一个量跟着变」的关系？有 → parameter，判 true。
第二步：有没有「一步一步执行、每步状态会变」的过程？有 → algorithm，判 true。
第三步：有没有「一层套一层 / 几个部件互相连」的结构？有 → structure，判 true。
第四步：有没有「两种以上做法可以拿同一串输入比」？有 → compare，判 true。
第五步：以上都没有，才落到「不该做」的某一类 → false。

【最关键的反向自检】
想象你真的做了这个 HTML：如果里面能放的东西就是「把正文分段塞进 <p> 或 <li>」，
那就是**假可视化**，必须判 worth=false。可视化必须提供正文给不了的东西——
「变」的过程、可调的参数、可点的结构、可对比的两条曲线。
但反过来不成立：**只要有上面这四样之一，就不该因为「正文已经写清楚了」而判 false**——
可视化的价值是让人不用读文字就获得直觉，不是「正文没写才做」。

【输出】只输出下面这一个 JSON，不要围栏、不要任何解释文字：
{"worth": true 或 false,
 "kind": "algorithm" | "structure" | "parameter" | "compare" | "geometry" | "none",
 "reason": "一句话说明判定理由（判 false 时要说清是上面哪一类）",
 "plan": "worth=true 时：打算做什么、交互怎么设计、用户能看到什么变化（2~4 句）；false 时给空串"}`

/**
 * 生成提示词。
 *
 * 「硬性要求」里第 2 条（完全自包含）与第 5 条（必须有交互）是**能被代码判定的**，
 * 所以它们才会被写死在这里：前端把 html 塞进 <iframe sandbox srcdoc> 并注入
 * `default-src 'none'`，任何外链都加载不到；而一份静态的 <p> 清单在详情页里
 * 和正文没有任何区别。这两条不写死，模型会稳定地违反。
 */
export const VIZ_GEN_SYSTEM_PROMPT = `你是一个前端工程师，为知识点制作一份**自包含**的交互 HTML 演示。

【硬性要求】
1. 只输出 HTML，不要 Markdown 围栏、不要解释文字。输出以两行注释头开始：
   <!--TITLE: 卡片标题（不超过 20 字）-->
   <!--DESC: 一句话说明这条演示什么（不超过 40 字）-->
   需要固定高度时再加一行 <!--HEIGHT: 420-->（160~1200 之间的整数）。
   紧跟着就是 <!DOCTYPE html>，中间不要有任何别的内容。
2. **完全自包含**：样式写 <style>，脚本写 <script>。**禁止一切外部请求**——
   不要 http:// / https:// / //cdn 之类的外链（外链脚本、外链字体、外链图片都不行），
   不要 @import 外链，不要 Google Fonts，不要 CDN 上的图表库。
   需要图形就用 <canvas> / 内联 <svg> / CSS 画。
   （唯一例外：内联 <svg> 上的 xmlns="http://www.w3.org/2000/svg" 属性必须保留。）
3. 尺寸：body 设 margin:0，内容在 16:9 的框里能完整看到，需要时内部自滚动。
4. 界面语言用中文。字体用系统字体栈：
   font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
5. **必须有交互或动画**：按钮、滑块、点击、自动播放，至少有一种。静态图不算。
6. 浅色底（#fff 或很浅的灰）深色字，颜色柔和；不要依赖外部主题、不要纯红纯绿。
7. 体积控制在 40 KB 以内（硬上限 256 KB）。
8. 内容只能来自给定的正文，**不要编造**正文之外的数值或结论；正文里的数值要准确搬进去。
   正文里的挖空标记 ==……== 去掉等号保留文字；LaTeX 公式改写成普通人能看懂的形式。

【输出示例（结构示意，不是内容）】
<!--TITLE: 页面置换算法对比-->
<!--DESC: 同一串访问序列下 OPT / FIFO / LRU 的缺页次数-->
<!--HEIGHT: 420-->
<!DOCTYPE html>
<html lang="zh-CN">…</html>`

export interface VizJudgeContext {
  title: string
  knowledge_type?: string
  content: string
  /** 子节点标题：容器节点的「结构」往往体现在这里 */
  children?: string[]
}

/** 判定用的 user 提示词。正文过长时只取前 2400 字——判定靠的是主题，不是全文。 */
export const VIZ_JUDGE_MAX_CONTENT_CHARS = 2400

export function buildVizJudgePrompt(ctx: VizJudgeContext): string {
  const parts: string[] = [`【标题】${ctx.title}`]
  if (ctx.knowledge_type) parts.push(`【类型】${ctx.knowledge_type}`)
  const body = (ctx.content ?? '').trim()
  parts.push(`【正文】\n${body.length > VIZ_JUDGE_MAX_CONTENT_CHARS ? body.slice(0, VIZ_JUDGE_MAX_CONTENT_CHARS) + '\n…（正文已截断）' : body}`)
  if (ctx.children && ctx.children.length > 0) {
    parts.push(`【子节点标题】\n${ctx.children.slice(0, 20).map((c) => `- ${c}`).join('\n')}`)
  }
  parts.push('请判断这个知识点是否值得做成交互 HTML 可视化，并按要求的 JSON 输出。')
  return parts.join('\n\n')
}

export interface VizGenContext {
  title: string
  content: string
  verdict: VizVerdict
}

/** 正文给生成阶段的量：要能抄准数值，所以比判定阶段给得多。 */
export const VIZ_GEN_MAX_CONTENT_CHARS = 6000

/**
 * 生成用的 user 提示词。
 *
 * `retryReason`：第一次生成被审核拒掉时，把**具体原因**回灌进第二次提示词。
 * 空手重试只会得到同一份坏输出（模型不知道自己哪里错了）。
 */
export function buildVizGenPrompt(ctx: VizGenContext, retryReason?: string): string {
  const body = (ctx.content ?? '').trim()
  const parts: string[] = [
    `【知识点标题】${ctx.title}`,
    `【正文】\n${body.length > VIZ_GEN_MAX_CONTENT_CHARS ? body.slice(0, VIZ_GEN_MAX_CONTENT_CHARS) + '\n…（正文已截断）' : body}`,
  ]
  if (ctx.verdict.plan) parts.push(`【审稿人给的做法】\n${ctx.verdict.plan}`)
  if (retryReason) {
    parts.push(
      `【上一次输出被拒绝，原因】${retryReason}\n` +
        '请针对这个原因重写一份，不要在同一个地方再错一次。',
    )
  }
  parts.push('请按输出格式要求，给出这一份交互 HTML。')
  return parts.join('\n\n')
}

// ───────────────────────────────────────────────────────────────────────────
// 解析与审核（纯函数，可单测）
// ───────────────────────────────────────────────────────────────────────────

function asString(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (v === null || v === undefined) return ''
  return String(v).trim()
}

/**
 * 解析判定结果。
 *
 * 两条刻意的宽容 + 一条刻意的严格：
 *   · 宽容 `worth` 的写法（true / "true" / 1 / "是"）——模型偶尔会写成字符串；
 *   · 宽容围栏与夹带解释（复用 repairJsonText）；
 *   · 严格的是**缺省**：`worth` 缺失或解析不出来一律当 false。
 *     「判不出来就做」会让整条流水线退化成「全都做」，那正是这一版要治的病。
 */
export function parseVizVerdict(raw: string): VizVerdict {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(repairJsonText(raw ?? '')) as Record<string, unknown>
  } catch {
    throw new VizRejectError(
      'VIZ_BAD_JSON',
      `判定返回的不是合法 JSON：${(raw ?? '').trim().slice(0, 200) || '(空)'}`,
    )
  }
  const w = obj.worth
  const worth = w === true || w === 1 || w === 'true' || w === '是' || w === 'yes'
  const rawKind = asString(obj.kind) as VizKind
  const kind: VizKind = worth && (VIZ_KINDS as readonly string[]).includes(rawKind) ? rawKind : 'none'
  return {
    worth,
    kind: kind === 'none' && worth ? 'algorithm' : kind,
    reason: asString(obj.reason).slice(0, 400),
    plan: worth ? asString(obj.plan).slice(0, 1500) : '',
  }
}

/** 从注释头里取一个字段，如 `<!--TITLE: xxx-->`。 */
function pickComment(s: string, key: string): string {
  const m = s.match(new RegExp(`<!--\\s*${key}\\s*:([\\s\\S]*?)-->`, 'i'))
  return m ? m[1]!.trim() : ''
}

/** 数组里第一个命中的下标，都不命中返回 -1。 */
function firstIndexOf(s: string, patterns: RegExp[]): number {
  let best = -1
  for (const p of patterns) {
    const m = s.match(p)
    if (m && m.index !== undefined && (best < 0 || m.index < best)) best = m.index
  }
  return best
}

/**
 * 外链检测。
 *
 * 为什么必须显式允许 `xmlns="http://www.w3.org/2000/svg"`：内联 SVG 少了它会
 * 在部分浏览器里不渲染，而它长得**完全像**一条外链。第一版没有这条例外时，
 * 所有用 SVG 画的演示都被判成「引用外部资源」整批拒掉。
 */
const RE_XMLNS = /xmlns\s*=\s*["']https?:\/\/www\.w3\.org\//gi
const RE_EXTERNAL_REF = /(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\//i
const RE_EXTERNAL_IMPORT = /@import\s+(?:url\()?\s*["']?\s*(?:https?:)?\/\//i
const RE_EXTERNAL_URL_FN = /url\(\s*["']?\s*(?:https?:)?\/\//i

/** 有脚本 / 画布 / 矢量图 / 可点控件，才算「不是纯文字」。 */
const RE_INTERACTIVE = /<(?:script|canvas|svg|button|input|select|textarea)\b/i

export interface HtmlAudit {
  ok: boolean
  code?: VizRejectCode
  message?: string
  bytes: number
}

/**
 * 生成结果的硬审核。这些判据全部可被代码判定，不依赖模型自觉。
 *
 * 顺序有意为之：先判「有没有东西」，再判「像不像可视化」，最后判体积——
 * 体积那条最贵（要 encode 整份 HTML），留给最不容易失败的一步。
 */
export function auditHtml(html: string): HtmlAudit {
  const s = (html ?? '').trim()
  const bytes = new TextEncoder().encode(s).length
  if (!s) return { ok: false, code: 'VIZ_EMPTY', message: '输出为空', bytes: 0 }
  if (!/<[a-z!]/i.test(s)) {
    return { ok: false, code: 'VIZ_EMPTY', message: '输出里没有任何 HTML 标签', bytes }
  }
  if (!RE_INTERACTIVE.test(s)) {
    return {
      ok: false,
      code: 'VIZ_NO_INTERACTION',
      message: '没有 script / canvas / svg，也没有任何可点控件——这是一份把正文抄进标签的假可视化',
      bytes,
    }
  }
  const withoutXmlns = s.replace(RE_XMLNS, 'xmlns=""')
  if (
    RE_EXTERNAL_REF.test(withoutXmlns) ||
    RE_EXTERNAL_IMPORT.test(s) ||
    RE_EXTERNAL_URL_FN.test(s)
  ) {
    return {
      ok: false,
      code: 'VIZ_EXTERNAL_REF',
      message: '引用了外部资源（CDN / 外链字体或图片）；详情页的 CSP 会全部挡掉，等于白做',
      bytes,
    }
  }
  if (bytes > MAX_VISUAL_HTML_BYTES) {
    return {
      ok: false,
      code: 'VIZ_TOO_LARGE',
      message: `体积 ${(bytes / 1024).toFixed(1)} KB 超过上限 ${(MAX_VISUAL_HTML_BYTES / 1024).toFixed(0)} KB（写入层会整条丢弃）`,
      bytes,
    }
  }
  return { ok: true, bytes }
}

/**
 * 解析生成结果。
 *
 * 为什么让模型直接吐 HTML 而不是吐 JSON：HTML 里有大量 `"`、换行、`\`（CSS 转义、
 * 正则），塞进 JSON 字符串后要么被转义链改坏，要么撞上 `\n`/`\f`/`\t` 那类二义性
 * 转义（`json-repair.ts` 里那一整段就是为它写的）。注释头 + 裸 HTML 没有这个问题。
 */
export function parseVizArtifact(raw: string, fallbackTitle = ''): VizArtifact {
  let s = (raw ?? '').trim()
  // 围栏（模型偶尔仍然加上）
  s = s.replace(/^```(?:html|HTML)?\s*/, '').replace(/```\s*$/, '').trim()

  const title = pickComment(s, 'TITLE')
  const description = pickComment(s, 'DESC')
  const heightRaw = pickComment(s, 'HEIGHT')

  const start = firstIndexOf(s, [
    /<!DOCTYPE/i,
    /<html[\s>]/i,
    /<svg[\s>]/i,
    /<canvas[\s>]/i,
    /<div[\s>]/i,
  ])
  if (start < 0) {
    throw new VizRejectError(
      'VIZ_EMPTY',
      `输出里找不到 HTML 正文（开头是「${s.slice(0, 80) || '(空)'}」）`,
    )
  }
  let html = s.slice(start).trim()
  // 截到最后一个 </html>：模型有时会在末尾再补一段解释
  const closeIdx = html.toLowerCase().lastIndexOf('</html>')
  if (closeIdx >= 0) html = html.slice(0, closeIdx + '</html>'.length)

  const audit = auditHtml(html)
  if (!audit.ok) throw new VizRejectError(audit.code!, audit.message!)

  const h = Number(heightRaw)
  const height =
    Number.isFinite(h) && h >= 160 && h <= 1200 ? Math.round(h) : undefined

  return {
    title: (title || fallbackTitle).slice(0, 40),
    description: description.slice(0, 60),
    ...(height !== undefined ? { height } : {}),
    html,
  }
}
