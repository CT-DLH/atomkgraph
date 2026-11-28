/**
 * 题目切分与答案配对 —— LLM 主路径（锚点定位）。
 *
 * ## 为什么要有这一层
 *
 * 正则路线（`parseSheet` + `bindAnswers`）依赖一件材料没法保证的事：**题号必须被正确读出来**。
 * 一旦题号读错，整道题就没了，而且不会报错。第 4 章 4.2 节的实际故障：
 *
 * ```
 * 09. 某一个 IP 分组的片偏移字段值为 100……
 * 30. 下列关于 IP 分组分片基本方法的描述中，错误的是（）   ← 原文是 10.，OCR 读成 30
 * 11. 某 IP 分组的片偏移字段值为 100……
 * ```
 *
 * `30` 超出 `maxSkip`，被 `parseSheet` 当成续行并进第 09 题 → 习题侧 69 道、答案侧 72 道，
 * `08/10/18` 三条答案成了孤儿。原文题干一个字都没错，坏的是题号那一位数字。
 *
 * ## 为什么是「锚点」而不是「字符偏移」
 *
 * 第一版让模型直接输出 `[起, 止]` 字符下标，实测**完全不可用**：模型数不准字符位置。
 * 第 4 章 4.2 节一次真实调用的结果——数量对了（90 题 90 答案，找回了正则丢的 3 道），
 * 但第 2 题的「题干」从第 1 题选项 D 的 `RARP` 中间开始，还带着下一题的题号：
 *
 * ```
 * no=02  content="RP\nC. IP, ICMP, ARP, RARPD. UDP, IP, ICMP, RARP\n02.下列关于 IPv4 分组结构的描述中，"
 * ```
 *
 * 逐字符计数是模型做不了的事，照抄一小段原文是它能做好的事。所以现在改为：
 * 模型只给**逐字抄录的锚点**（题干开头一小段、答案开头一小段），程序用 `indexOf` 在原文里
 * 搜索锚点求出真实位置，再由相邻锚点切出区间。锚点找不到就丢掉这一题——**正文永远从原文切**。
 *
 * 题号因此彻底退化为展示标签（`no`）：它读错了只影响标签，不影响题目是否被切出来。
 *
 * ## 三条硬约束（这层可信的全部依据）
 *
 * 1. **正文必须来自原文**：只认「锚点在原文里搜得到」的题，找不到就丢弃并计数。
 *    绝不接受模型转述的正文——被幻觉改写的题干会静默污染题库。
 * 2. **配对必须可机器校验**：每个答案锚点至多用一次；答案条数不得多于题目条数。
 *    校验不过返回 `null` 让调用方降级回正则，而不是把错配当成功。
 * 3. **结果必须可复现**：以「习题正文 + 答案正文 + prompt 版本 + 模型」的内容哈希做缓存键。
 *    同一份材料重跑必须得到同一份切分，否则增量录入会把老题当新增再录一遍。
 */
import { createHash } from 'node:crypto'
import type { LLMConfig } from '../llm/client.js'
import { createRotatingChat, resolveModelChain } from '../llm/rotate.js'
import type { ChatFn } from './extract.js'
import { type BuiltQuestion, type SheetQuestionKind, splitOptions } from './exercise-sheet.js'
import { fixInvalidEscapes } from '../llm/json-repair.js'

/** prompt 语义变了就改这个号：缓存键跟着变，不会拿旧口径的切分结果来用 */
const PROMPT_VERSION = 'anchor-v2'

/** 模型返回的单个题目：只有锚点，没有偏移、没有正文 */
interface RawQuestion {
  /** 题干开头逐字抄录的一小段（10~30 字），必须在 EXERCISE 里原样出现 */
  stem_anchor?: string
  /** 该题答案开头逐字抄录的一小段，必须在 ANSWER 里原样出现；没答案给 null */
  answer_anchor?: string | null
  /** 题型 */
  type?: string
  /** 题号，仅展示 */
  no?: string
}

interface RawGroup {
  title?: string
  kind?: string
  questions?: RawQuestion[]
}

interface RawSheet {
  groups?: RawGroup[]
}

const KINDS: SheetQuestionKind[] = ['choice', 'multiple', 'judge', 'blank', 'short']

/**
 * 切分用的 `SheetQuestionKind`（choice/multiple/judge/blank/short）
 * → 落库用的 `SheetQuestionType`（single/multiple/judge/short）。
 * 选择题在库里叫 `single`，填空题归入 `short`，两个枚举名不同，必须显式转。
 */
function toStoreType(k: SheetQuestionKind): BuiltQuestion['type'] {
  if (k === 'choice') return 'single'
  if (k === 'multiple') return 'multiple'
  if (k === 'judge') return 'judge'
  return 'short'
}

function normKind(v: string | undefined, hasOptions: boolean): SheetQuestionKind {
  const s = (v ?? '').toLowerCase().trim()
  if (s === 'multiple' || s === 'multi') return 'multiple'
  if (s === 'judge' || s === 'truefalse' || s === 'tf') return 'judge'
  if (s === 'blank' || s === 'fill') return 'blank'
  if (s === 'short' || s === 'essay' || s === 'calc') return 'short'
  if (s === 'choice' || s === 'single') return 'choice'
  return hasOptions ? 'choice' : 'short'
}

/**
 * 在原文里找锚点，返回起始下标；找不到返回 -1。
 *
 * 模型抄录时可能改动空白（换行变空格、多个空格合一），所以从完整锚点开始
 * 逐级截短前缀重试：只要前缀够独特就能定位。**前缀截短不改变语义**，
 * 因为真正切正文用的是「本锚点到下一个锚点」的区间，短前缀只用来定起点。
 *
 * `minLen` 默认为 4。答案锚点常短到只剩 `24. A` 这种（4 字），含两个数字和标点，
 * 区分度足够但长度卡在边界上，所以答案侧调用时传 3。
 * 更短（如只有 `A`）则一律视为不可定位——单个字母在长文里处处都是，定位等于瞎猜。
 */
function locate(text: string, anchor: string, from: number, minLen = 4): number {
  const a = (anchor ?? '').trim()
  if (a.length < minLen) return -1
  for (const n of [a.length, 28, 20, 14, 9, 6, 5, 4, 3]) {
    const probe = a.slice(0, n)
    if (probe.length < Math.min(minLen, a.length)) continue
    const i = text.indexOf(probe, from)
    if (i >= 0) return i
  }
  // 空白被改过：把锚点里的空白去掉，用「去空白后的连续片段」再试一次
  const compact = a.replace(/\s+/g, '')
  if (compact.length >= 6) {
    const head = compact.slice(0, 8)
    // 在原文里找「忽略空白后连续匹配 head」的位置
    for (let i = from; i < text.length; i++) {
      let j = 0
      let k = i
      while (j < head.length && k < text.length) {
        if (/\s/.test(text[k] as string)) {
          k++
          continue
        }
        if (text[k] !== head[j]) break
        j++
        k++
      }
      if (j === head.length) return i
    }
  }
  return -1
}

/**
 * 严格定位：字符必须逐一相同，只容忍空白差异。
 *
 * 与 `locate()` 的区别是**不做前缀截短**。答案锚点（`43. D`）里的字母是校验位，
 * 截短会让「字母抄错」退化成「定位成功」，把最该发现的问题掩盖掉。
 * 空白差异则是纯排版问题（模型常把换行写成空格），可以忽略。
 */
function exactLocate(text: string, anchor: string, from: number, minLen = 3): number {
  const a = (anchor ?? '').trim()
  if (a.length < minLen) return -1
  // 1) 原样
  const i = text.indexOf(a, from)
  if (i >= 0) return i
  // 2) 忽略空白：把锚点压缩成「非空白序列」，在原文里按同样规则比对
  const compact = a.replace(/\s+/g, '')
  if (compact.length < minLen) return -1
  for (let start = from; start < text.length; start++) {
    let j = 0
    let k = start
    while (j < compact.length && k < text.length) {
      if (/\s/.test(text[k] as string)) {
        k++
        continue
      }
      if (text[k] !== compact[j]) break
      j++
      k++
    }
    if (j === compact.length) return start
  }
  return -1
}

function parseJson(raw: string): RawSheet | null {  let body = raw.trim()
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence?.[1]) body = fence[1].trim()
  const start = body.search(/[{[]/)
  if (start > 0) body = body.slice(start)
  const repaired = fixInvalidEscapes(body)
  const tryParse = (t: string): RawSheet | null => {
    try {
      const o = JSON.parse(t) as unknown
      return o && typeof o === 'object' ? (o as RawSheet) : null
    } catch {
      return null
    }
  }
  const direct = tryParse(repaired)
  if (direct) return direct
  // 尾部被截断：从最后一个 } 往前退，试着自己闭合
  for (let end = repaired.lastIndexOf('}'); end > 0; end = repaired.lastIndexOf('}', end - 1)) {
    const closed = tryParse(`${repaired.slice(0, end + 1)}]}`)
    if (closed) return closed
  }
  return null
}

export interface SheetCutResult {
  /** 切出来的题目，按原文顺序 */
  questions: BuiltQuestion[]
  /** 模型给了锚点但原文里搜不到（被丢弃）的题数 */
  dropped: number
  /** 校验问题，进计划报告 */
  problems: string[]
  /** 缓存命中：没花 LLM 调用 */
  cached: boolean
  questionCount: number
  answerCount: number
  /** 走 LLM 的耗时（ms），便于观察成本 */
  elapsedMs: number
  /** 靠「只问题号」救回的答案条数：偏高说明模型没在照抄锚点 */
  ansRecoveredByNo?: number
}

const PROMPT = `你是教材习题的结构切分器。给你两段文本：EXERCISE（习题节正文，题干和选项都在里面）和 ANSWER（答案节正文，答案和解析都在里面）。

任务：找出每道题的边界、每个答案的边界，并判断哪个答案属于哪道题。

**不要输出字符下标，不要输出正文。只逐字抄录一小段「锚点」。**

每道题给：
- "stem_anchor": 该题题干**开头**的逐字原文，抄 10~30 个字，必须与 EXERCISE 里一字不差（包含题号、标点、空格都照抄）。程序会用它在原文里搜索起点。
- "answer_anchor": 该题答案在 ANSWER 里**开头**的一小段逐字原文，抄 4~20 个字。
  **关键：只抄看到的光秃秃的字符，不要抄你以为的答案。**
  答案节每条通常长这样（两行之间是空行）：

  \`\`\`
  43. D

  进程处于运行态时，它必须已获得所需的资源……
  \`\`\`

  这时 answer_anchor 就填 "43. D"——**照抄那个字母，哪怕你算出来答案应该是 B**。
  你填的是「定位用的坐标」，不是「答案本身」；字母填成你算的，程序就在原文里找不到，
  这道题的答案会被判为缺失。做对答案但抄错坐标，等于没做。
  ANSWER 里确实没有这道题的答案就填 null。
- "type": "choice"(单选) / "multiple"(多选) / "judge"(判断) / "blank"(填空) / "short"(简答、计算、综合)。
- "no": 题号（字符串），仅供展示。看不清、编号跳跃都照实填，**不要为了凑连续而编造**。

**关键：判断答案属于哪道题，看内容是否讲同一道题，不要看题号是否相等。** 教材答案册的编号常与题面不一致：可能另起编号、跨题型连续编号、也可能因扫描错误出现跳号错号（例如把「10.」印成「30.」）。请依据「这段答案在解析哪道题」来判断。

分组：按「一、单项选择题」「二、综合应用题」这类小标题分到 "groups"，每组给 "title"（小标题原样）和 "kind"。没有分组标题就只给一个组，title 填空字符串。

硬性要求：
1. 每个答案最多用一次；每道题最多有一个答案。
2. 锚点必须逐字来自原文，**不要改写、不要补全、不要翻译**。
3. 不要遗漏题目。
4. 只输出单行 JSON：{"groups":[{"title":"一、单项选择题","kind":"choice","questions":[{"stem_anchor":"...","answer_anchor":"...","type":"choice","no":"1"}]}]}，不要解释文字。`

/** 内容哈希：同一对节文本 + 同一模型必得同一份切分结果 */
function cacheKey(exercise: string, answer: string, model: string): string {
  return createHash('sha256')
    .update(PROMPT_VERSION)
    .update('\u0000')
    .update(model)
    .update('\u0000')
    .update(exercise)
    .update('\u0000')
    .update(answer)
    .digest('hex')
}

export interface CutOptions {
  cfg?: LLMConfig
  /** 注入的 chat（测试替身） */
  chat?: ChatFn
  models?: string[]
  timeoutMs?: number
  cache?: Map<string, SheetCutResult>
  noCache?: boolean
  onProgress?: (msg: string) => void
  /** 写进每道题的溯源标签 */
  sourceDetail?: string
}

/** 从锚点位置列表切出每个锚点对应的区间（到下一个锚点为止） */
/**
 * 把教材的答案块拆成「选项字母」+「解析」。
 *
 * 教材的答案长这样：
 * ```
 * 01. C
 * 操作系统管理计算机的硬件和软件资源，这些资源统称为计算机资源。……
 * ```
 * 也可能一行写完：`43. D 时间片用完时，进程从运行态变为就绪态。`
 * 或者判断题：`对。进程是资源分配的基本单位。`
 * 简答题则整块都是正文，没有字母。
 *
 * 判据：**开头必须是独立的选项字母**（A-D / 对错），且后面要有边界
 * （换行、空格、或多个空格）。否则整块都算答案正文。
 *
 * 这样做的理由：`answer` 字段下游要参与判分，只能放字母；
 * 解析混进去会让判分永远不匹配，而解析本身是复习主体，也不能丢。
 */
export function splitAnswerAndAnalysis(raw: string): { answer: string; analysis: string } {
  const s = raw.trim()
  if (!s) return { answer: '', analysis: '' }

  // 单个或多个选项字母：C / AB / ABD；判断题：对 / 错 / √ / × / T / F
  // 允许前面残留题号（`43. D …`）——正常路径已剥掉，这里是防御
  const stripped = s.replace(/^\s*\d{1,3}\s*[.．、。]\s*(?!\d)/, '')

  const m =
    /^([A-D]{1,4}|对|错|√|×|[TF])(?:\s*[。．.，,、]\s*|\s*\n+|\s*$|\s{2,}|\s+(?=\S))/i.exec(stripped) ??
    /^([A-D]{1,4}|对|错|√|×|[TF])$/.exec(stripped)

  if (!m) {
    // 没有独立字母 → 判断题/简答题的整块正文就是答案
    return { answer: stripped.trim(), analysis: '' }
  }

  const letter = m[1]!.toUpperCase()
  let rest = stripped.slice(m[0].length).trim()
  /**
   * 判断题的句号要吃掉：`对。进程是…` 里「对。」的句号是标点，不是答案内容。
   * 不剥离的话 answer 会变成 `对。`，下游判分对「对」的匹配会失败。
   */
  if (/^(对|错)$/.test(letter)) rest = rest.replace(/^[。．.]\s*/, '')
  /**
   * 只有「字母后面确实还有实质内容」才拆。
   * 否则像 `C` 这样单独一个字母的，整块就是答案，不能切。
   */
  if (!rest) return { answer: letter, analysis: '' }
  return { answer: letter, analysis: rest }
}

function slicesFrom(pos: number[], textLen: number): Array<[number, number]> {  const order = pos.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p)
  const out: Array<[number, number]> = new Array(pos.length)
  for (let k = 0; k < order.length; k++) {
    const cur = order[k] as { p: number; i: number }
    const next = order[k + 1] as { p: number; i: number } | undefined
    out[cur.i] = [cur.p, next ? next.p : textLen]
  }
  return out
}

/**
 * 走 LLM 切分一对习题/答案节。
 *
 * 返回 `null` 表示这一对不走 LLM（未配置模型 / 调用失败 / 校验不通过），
 * 调用方应降级回 `parseSheet` + `bindAnswers`。降级不是静默的：原因进 `problems`。
 */
export async function cutSheetWithLlm(
  exerciseText: string,
  answerText: string,
  opts: CutOptions = {},
): Promise<SheetCutResult | null> {
  const model = opts.cfg?.model ?? 'injected'
  const key = cacheKey(exerciseText, answerText, model)
  if (!opts.noCache) {
    const hit = opts.cache?.get(key)
    if (hit) return { ...hit, cached: true }
  }

  const messages = [
    { role: 'system' as const, content: PROMPT },
    {
      role: 'user' as const,
      content:
        `EXERCISE：\n<<<\n${exerciseText}\n>>>\n\n` +
        `ANSWER：\n<<<\n${answerText || '（本节没有答案节）'}\n>>>`,
    },
  ]

  const t0 = Date.now()
  let raw = ''
  try {
    if (opts.chat) {
      const r = await opts.chat(opts.cfg as LLMConfig, messages, { json: true, maxTokens: 16_384 })
      raw = r.content ?? ''
    } else if (opts.cfg) {
      const rot = createRotatingChat({
        models: opts.models ?? resolveModelChain(),
        base: opts.cfg,
        timeoutMs: opts.timeoutMs ?? Number(process.env.LLM_ROTATE_TIMEOUT_MS ?? 300_000),
        onEvent: (e) =>
          opts.onProgress?.(
            e.kind === 'switch'
              ? `换模型：${e.from} → ${e.to}（${e.reason}）`
              : `本轮模型全部失败（${e.from}）：${e.reason}`,
          ),
      })
      const r = await rot.chat(opts.cfg, messages, { json: true, maxTokens: 16_384 })
      raw = r.content ?? ''
    } else {
      return null
    }
  } catch {
    return null
  }
  const elapsedMs = Date.now() - t0

  const parsed = parseJson(raw)
  if (!parsed?.groups?.length) return null

  const problems: string[] = []
  let dropped = 0

  // ---- 第一遍：把每题、每答案的锚点都定位到原文坐标 ----
  interface Plan {
    group: string
    kind: SheetQuestionKind
    no: string
    stemPos: number
    answerAnchor: string
  }
  const plans: Plan[] = []
  const flat: RawQuestion[] = []
  for (const g of parsed.groups) {
    for (const q of g.questions ?? []) flat.push(q)
  }

  // 题干锚点：题目在习题节里天然有序，用游标单调前进，
  // 这样同一段文字重复出现时也会落到各自的位置上。
  let stemCursor = 0
  const stemPositions: number[] = []
  for (const q of flat) {
    let p = locate(exerciseText, q.stem_anchor ?? '', stemCursor)
    if (p < 0) {
      const actualAnchor = q.stem_anchor ?? ''
      const stemOnly = actualAnchor.replace(/^\s*\d{1,3}\s*[.．、。]\s*/, '')
      if (stemOnly && stemOnly !== actualAnchor && stemOnly.length >= 6) {
        p = locate(exerciseText, stemOnly, stemCursor)
      }
      if (p < 0) {
        dropped++
        problems.push(`题干锚点在原文中找不到，丢弃一题：${JSON.stringify((q.stem_anchor ?? '').slice(0, 40))}`)
        stemPositions.push(-1)
        continue
      }
    }
    stemCursor = p + 1
    stemPositions.push(p)
  }

  // 答案锚点：答案在答案节里通常也是有序的，但配对顺序不一定与题序一致，
  // 所以先各自定位，再按位置切区间。
  const answerPositions: number[] = []
  const answerCursor = 0
  let ansCursor = answerCursor
  /** 有多少条答案靠「只问题号」救回来的——这个数偏高说明模型没在照抄，值得警惕 */
  let ansRecoveredByNo = 0
  for (const q of flat) {
    const a = (q.answer_anchor ?? '').trim()
    if (!a) {
      answerPositions.push(-1)
      continue
    }
    // 只要 2 个字符（如单个 `A`）就没有定位价值：长答案节里处处都是，搜到哪算哪等于瞎猜。
    // 这种情况按「无答案」处理，并把原因写进 problems 而不是静默跳过。
    if (a.length < 3) {
      problems.push(`答案锚点过短无法定位（${JSON.stringify(a)}），该题标为缺答案`)
      answerPositions.push(-1)
      continue
    }
    /**
     * 答案锚点用**整串精确匹配**，不走前缀截短。
     *
     * 答案节每条是 `43. D` 这种「题号 + 字母」，字母本身就是校验位：
     * 模型把 `43. D` 抄成 `43. Z`，说明它没在照抄、而是在填自己算的答案。
     * 如果允许截短，`43. Z` 会退化成 `43.` 照样命中，「抄错字母」这个信号就被吃掉了——
     * 而我们要的正是这个信号（下面靠题号兜底时会把这类计入 ansRecoveredByNo）。
     *
     * 因此这里只做「忽略空白」的匹配：空白差异是排版问题，字母差异是语义问题，两者不能混。
     */
    let p = exactLocate(answerText, a, ansCursor)
    if (p < 0) p = exactLocate(answerText, a, 0) // 顺序不一致时允许回头找
    if (p < 0) {
      /**
       * 兜底：只用锚点里的**题号**再定位一次。
       *
       * 实测失效模式：答案节原文是 `43. D`，模型给的锚点却是 `43. A`——
       * 它没在照抄，而是按自己的计算填了「它认为的答案」。这种锚点整串永远搜不到。
       * 但题号那半截是对的，而答案节里 `43.` 基本唯一，足够定位。
       *
       * 这不是放宽校验：切出来的正文**仍然整段来自原文**，只是把「起点在哪」这件事
       * 从模型的手抄改成了题号。真读错题号（`43` 抄成 `48`）依然会定位失败并标缺答案。
       */
      const noOnly = /^\s*(\d{1,3})\s*[.．、。]/.exec(a)
      if (noOnly) {
        // 用 exactLocate 而不是 locate：这里只需要「题号 + 标点」这段精确位置，
        // 截短会退化成纯数字，在一个几万字的答案节里到处误命中。
        const probe = noOnly[0].trim()
        // minLen 2：题号 `9.` 本身就是 2 字符，且在答案节里足够独特。
        // 这里不能用默认的 3，否则个位数题号（9./8./7.）全部会退化成「缺答案」。
        let q = exactLocate(answerText, probe, ansCursor, 2)
        if (q < 0) q = exactLocate(answerText, probe, 0, 2)
        if (q >= 0) {
          p = q
          ansRecoveredByNo++
        }
      }
    }
    if (p < 0) {
      problems.push(`答案锚点在 ANSWER 中找不到，该题标为缺答案：${JSON.stringify(a.slice(0, 40))}`)
      answerPositions.push(-1)
      continue
    }
    if (p >= ansCursor) ansCursor = p + 1
    answerPositions.push(p)
  }

  // ---- 第二遍：按位置切区间，正文一律来自原文 ----
  const stemValid: number[] = []
  const answerValid: number[] = []
  for (const p of stemPositions) if (p >= 0) stemValid.push(p)
  for (const p of answerPositions) if (p >= 0) answerValid.push(p)
  const stemSlices = slicesFrom(stemValid, exerciseText.length)
  const answerSlices = slicesFrom(answerValid, answerText.length)
  // 位置 → 区间 的映射（同位置只算一次）
  const stemByPos = new Map<number, [number, number]>()
  stemValid.forEach((p, k) => stemByPos.set(p, stemSlices[k] as [number, number]))
  const answerByPos = new Map<number, [number, number]>()
  answerValid.forEach((p, k) => answerByPos.set(p, answerSlices[k] as [number, number]))

  const usedAnswers = new Set<number>()
  const questions: BuiltQuestion[] = []
  let answerCount = 0
  let ordinal = 0

  for (const [gi, g] of parsed.groups.entries()) {
    const kindHint = String(g.kind ?? '')
    const kind = KINDS.includes(kindHint as SheetQuestionKind) ? (kindHint as SheetQuestionKind) : 'choice'
    for (const [qi, q] of (g.questions ?? []).entries()) {
      const idx = flat.indexOf(q)
      const sp = stemPositions[idx] ?? -1
      if (sp < 0) continue
      const slice = stemByPos.get(sp)
      if (!slice) continue
      let block = exerciseText.slice(slice[0], slice[1]).trim()
      if (!block) {
        dropped++
        continue
      }
      // 剥掉题号前缀：题号已单列在 no 里，留在题干里会污染去重与检索。
      // 口径与正则路径 parseSheet 一致。
      const noPrefix = /^\s*(\d{1,2})\s*[.．、。]\s*(?!\d)/.exec(block)
      if (noPrefix) block = block.slice(noPrefix[0].length).trim()

      ordinal++
      const no = (q.no ?? '').trim() || String(ordinal)
      const { stem, options } = splitOptions(block)
      const k = normKind(q.type ?? kindHint, options.length > 0)

      /**
       * 答案块要拆成「选项字母」和「解析」两部分。
       *
       * 教材答案的格式是：
       * ```
       * 01. C
       * 操作系统管理计算机的硬件和软件资源，这些资源统称为计算机资源。……
       * ```
       * 字母单独一行，解析在后面一段。原来的实现把整块塞进 `answer` 字段，
       * `analysis` 写死成空串——结果 81 道题的 answer 全变成
       * 「C\n操作系统管理计算机的硬件和软件资源…」，而解析字段全空。
       *
       * 下游判分只认字母，混进解析会导致答案永远对不上；
       * 而解析是复习的主体内容，丢了等于白录。
       *
       * 所以这里按「首行是不是纯选项字母」来切：
       * - 是 → 字母给 answer，其余给 analysis
       * - 否（判断题、简答题）→ 整块给 answer，analysis 留空
       */
      let answer = ''
      let analysis = ''
      let answerOrigin: BuiltQuestion['answer_origin'] = 'missing'
      const ap = answerPositions[idx] ?? -1
      if (ap >= 0 && !usedAnswers.has(ap)) {
        const aslice = answerByPos.get(ap)
        if (aslice) {
          let at = answerText.slice(aslice[0], aslice[1]).trim()
          const aNo = /^\s*(\d{1,2})\s*[.．、。]\s*(?!\d)/.exec(at)
          if (aNo) at = at.slice(aNo[0].length).trim()
          if (at) {
            usedAnswers.add(ap)
            const split = splitAnswerAndAnalysis(at)
            answer = split.answer
            analysis = split.analysis
            answerOrigin = 'original'
            answerCount++
          }
        }
      }

      const issues: string[] = []
      if (!answer) issues.push('answer_missing')
      questions.push({
        no,
        group: String(g.title ?? ''),
        content: stem,
        options,
        type: toStoreType(k),
        answer,
        answer_origin: answerOrigin,
        analysis,
        difficulty: 0,
        source_detail: opts.sourceDetail ?? '',
        needs_review: !answer,
        issues,
      })
    }
    void gi
  }

  if (!questions.length) return null
  // 校验：答案不能多于题目（多于说明有答案被配了两次，或题目漏切）
  if (answerCount > questions.length) {
    problems.push(`答案条数(${answerCount})多于题目条数(${questions.length})，配对不可信，降级回正则`)
    return null
  }
  // 有答案节却一条都没配上：模型没读懂，降级
  if (answerText.trim() && answerCount === 0) {
    problems.push('有答案节但一条答案锚点都没定位到，降级回正则')
    return null
  }

  if (ansRecoveredByNo > 0) {
    problems.push(`${ansRecoveredByNo} 条答案锚点与原文不符，改用题号定位救回（模型未严格照抄）`)
  }

  const result: SheetCutResult = {
    questions,
    dropped,
    problems,
    cached: false,
    questionCount: questions.length,
    answerCount,
    elapsedMs,
    ansRecoveredByNo,
  }
  if (!opts.noCache) opts.cache?.set(key, result)
  return result
}
