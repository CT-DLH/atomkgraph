// 语料编目 + 卷组规划（题目流水线最前面的两层：**看清有什么** → **决定怎么读**）
//
// 为什么这一层必须存在：
//   `question-ingest.ts` 是「一份文件一条命令」，它只看得到一份 PDF，因此永远不可能知道
//   「试题.pdf 的答案在隔壁的答案解析.pdf 里」。70 份真题实测：第 1–10 届是四份文件配对
//   （数学专业类 试题/答案 + 非数学专业类 试题/答案），落进库的第一届 11 题答案全空，
//   而答案就在同目录；答案解析那份单独跑，又把「第一题（参考解析）」抽成一道假题。
//
//   所以顺序只能是：**整批文件先编目成一份清单（全局视图）→ 模型先把卷组整理出来 →
//   再按组抽题**。编目很便宜（只读文本层，不调模型），规划只花一次调用。
//
// 这一层**只出计划**：不解析成题、不写库。「整理内容」和「写入」分开，才有可能看清楚了再动手。
//
// 与 `exercise-sheet.ts` 的分工：那个是「同一份文本里题号和答案都在」的确定性切分
// （`一、单项选择题` + `01.` + 同号答案）。竞赛卷是「题和答案各一个文件、题号是
// `一、二、` 和 `(1)(2)`」，确定性规则吃不下，得先知道哪两份该配成一组。

import { readdirSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'

import { chat, loadConfig, LLMError } from '../llm/client.js'
import { repairJsonText } from '../llm/json-repair.js'
import { withTransientRetry } from '../llm/retry.js'
import { parseFile, ParseError } from './parse.js'
import type { LayerVerdict } from './text-layer-quality.js'

/** 一份文件在清单里的样子。模型只看得到这个，看不到原文件。 */
export interface CorpusFile {
  /** 稳定短 id（f1…fN）——**模型只能用这些 id 指代文件** */
  id: string
  path: string
  /** 相对语料根目录的路径，展示用 */
  rel: string
  pages: number
  chars: number
  layer: LayerVerdict | 'empty'
  /** 文件名里能直接读出来的线索（只是提示，不是结论） */
  hints: FileHints
  /** 正文开头一小段：乱码文件在这里就会露馅，比 verdict 更直观 */
  head: string
  error?: string
}

export interface FileHints {
  /** 第 N 届 */
  edition?: string
  /** 初赛 / 补赛 / 第二次补赛 */
  round?: string
  /** 数学A类 / 非数学B类 / 数学专业类 … */
  track?: string
  /** 从文件名猜的卷别（**仅提示**，最终以模型判断为准） */
  role?: 'questions' | 'answers' | 'combined'
}

export type FileRole = 'questions' | 'answers' | 'combined' | 'duplicate'
export type GroupAction = 'pair' | 'single' | 'skip'

export interface PlannedFile {
  file_id: string
  role: FileRole
}

export interface CorpusGroupPlan {
  id: string
  /** 「第一届 非数学专业类」这种人能读的组名 */
  title: string
  action: GroupAction
  files: PlannedFile[]
  /** 组里有文件文本层不可读 → 抽题必须走视觉。**由代码算，不信模型自述** */
  needs_vision: boolean
  reason: string
}

export interface CorpusPlan {
  root: string
  files: CorpusFile[]
  groups: CorpusGroupPlan[]
  ungrouped: Array<{ file_id: string; why: string }>
  /** 校验没过的条目。非空就必须修计划，不能直接拿去跑 */
  problems: string[]
  /** 代码替模型纠正过的地方（不拦执行，但必须让人看见） */
  warnings: string[]
  stats: {
    files: number
    groups: number
    pairs: number
    singles: number
    skipped: number
    needs_vision: number
    rescued: number
    llm_calls: number
  }
}

const HEAD_CHARS = 160
const MAX_FILES = 400

/** 递归列出 PDF。 */
function listPdfs(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e)
      if (statSync(p).isDirectory()) walk(p)
      else if (extname(p).toLowerCase() === '.pdf') out.push(p)
    }
  }
  walk(dir)
  return out.sort()
}

const CN_NUM = '一二三四五六七八九十百'

/**
 * 从文件名读线索。
 *
 * 只做「几乎不会错」的三种：届、轮次（补赛）、类别。
 * **卷别故意排在最后判**：`试题及参考答案` 同时含「参考答案」，先判 answers 会把合订卷
 * 误标成纯答案册——实测第 15–17 届全是这种合订卷。
 */
export function readHints(basename: string): FileHints {
  const hints: FileHints = {}
  const edition = basename.match(new RegExp(`第[${CN_NUM}\\d]+届`))
  if (edition) hints.edition = edition[0]
  const round = basename.match(/第[一二]次补赛|补赛/)
  if (round) hints.round = round[0]
  const track = basename.match(/[（(]([^（()）]*(?:数学|专业)[^（()）]*类)[）)]/)
  if (track?.[1]) hints.track = track[1]

  if (/试题及答案|试题及参考答案|试题及答案解析|试题及解答/.test(basename)) hints.role = 'combined'
  else if (/答案解析|参考答案|答案/.test(basename)) hints.role = 'answers'
  else if (/试题|试卷/.test(basename)) hints.role = 'questions'
  return hints
}

/** 把正文压成一行，供模型判断这份文件到底是什么。 */
function digest(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, HEAD_CHARS)
}

/**
 * 编目：把目录变成清单。
 *
 * `ocr: 'off'` 是刻意的——编目只回答「这份文件能不能直接读」，不回答「里面有几道题」。
 * 一旦在这里开 OCR，70 份的文件清单要跑几小时，而规划阶段根本用不上正文。
 */
export async function catalogCorpus(
  root: string,
  opts: { maxFiles?: number; onFile?: (f: CorpusFile, i: number, total: number) => void } = {},
): Promise<CorpusFile[]> {
  const all = listPdfs(root)
  const paths = all.slice(0, opts.maxFiles ?? MAX_FILES)
  const files: CorpusFile[] = []
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!
    const id = `f${i + 1}`
    const rel = relative(root, path)
    const hints = readHints(rel.replace(/\\/g, '/').split('/').pop() ?? rel)
    let entry: CorpusFile
    try {
      const doc = await parseFile(path, { ocr: 'off', useCache: true })
      entry = {
        id,
        path,
        rel,
        pages: doc.pages.length,
        chars: doc.markdown.length,
        layer: doc.text_layer?.verdict ?? 'usable',
        hints,
        head: digest(doc.markdown),
      }
    } catch (e) {
      // 无文本层不是「读失败」，而是「这份文件需要视觉」——两者要分开记，
      // 否则规划阶段会把纯扫描件当成坏文件跳过。
      const emptyDoc = e instanceof ParseError && e.code === 'EMPTY_DOCUMENT'
      entry = {
        id,
        path,
        rel,
        pages: 0,
        chars: 0,
        layer: emptyDoc ? 'empty' : 'too_sparse',
        hints,
        // 这里必须写明「是扫描件、不是空文件」：清单里只写「0页0字」时，模型会把真卷子
        // 判成「残缺件，跳过」（实测 14 届第二次补赛 A/B 两份就是这么被判死的）
        head: emptyDoc ? '（整份无文本层：扫描件，需要视觉 OCR，不是空文件）' : '',
        ...(emptyDoc ? {} : { error: (e as Error).message.slice(0, 120) }),
      }
    }
    files.push(entry)
    opts.onFile?.(entry, i + 1, paths.length)
  }
  return files
}

// ---------------------------------------------------------------------------
// 规划：一次调用，让模型把「哪些文件是同一场考试、各自什么角色」整理出来
// ---------------------------------------------------------------------------

export const CORPUS_PLAN_SYSTEM_PROMPT = `你是语料编目员。给你一批试卷文件的清单（文件名、页数、字数、文本层状态、正文开头），
你的任务**只是把它们分成「卷组」**，不做别的：不抽题、不总结题目内容、不猜测题目数量。

一个「卷组」= 一场考试的全部材料。判断依据按可靠性排序：
1. 文件名里的届次（第一届全国大学生数学竞赛、第十二届…）——**不同届绝不合并**；
2. 轮次：初赛 / 补赛 / 第二次补赛 是**不同场次**，必须分开；
3. 类别：数学A类、数学B类、非数学A类、非数学B类、数学专业类、非数学专业类 —— 题目不同，**必须分开**；
4. 文件名里的卷别后缀：「试题」「答案解析」「试题及参考答案」。

每份文件的 role 四选一：
- "questions"：只有题目，没有答案；
- "answers"：只有答案解析，题目本身不在里面；
- "combined"：一份文件里同时有题目和答案（文件名含「试题及参考答案」「试题及答案解析」）；
- "duplicate"：与组内另一份文件内容重复（同名的副本、不同格式的同卷），只留一份。

每组的 action 三选一：
- "pair"：一份 questions + 一份 answers 配成一组（这是最常见的形态）；
- "single"：单份文件自足（combined 卷，或只有题没有答案册）；
- "skip"：不该进库的文件（封面、说明、目录、残缺件、重复件）。

硬性要求：
- **清单里每一份文件都必须出现在某个组里，且只能出现一次**。漏一份、重复一份都算错。
- pair 组必须恰好一份 questions + 恰好一份 answers。
- single 组只能有一份文件，role 是 combined 或 questions。
- 文本层状态写「乱码 / 近扫描 / 无文本层」只说明**这份文件要走视觉 OCR**，**绝不是跳过理由**。
  只有「内容重复、封面、说明、目录、残页」才可以 skip，且必须在 reason 里说清是哪种。
- 拿不准时，宁可分成两组（skip 掉不确定的），也不要强行配对：配错会让整组答案张冠李戴。

只输出 JSON，不要解释，不要 Markdown 代码块：
{"groups":[{"title":"第一届 非数学专业类","action":"pair","reason":"一句话理由","files":[{"file_id":"f3","role":"questions"},{"file_id":"f4","role":"answers"}]}],"notes":["全局备注，比如某几届缺答案册"]}`

function buildPlanUserPrompt(files: CorpusFile[]): string {
  const lines = files.map((f) => {
    const h = f.hints
    const tag = [h.edition, h.track, h.round, h.role].filter(Boolean).join(' / ') || '（文件名没有线索）'
    const layer =
      f.layer === 'usable' ? '可读' : f.layer === 'mojibake' ? '乱码' : f.layer === 'empty' ? '无文本层' : '近扫描'
    return `${f.id} | ${tag} | ${layer} ${f.pages}页 ${f.chars}字 | ${f.rel.replace(/\\/g, '/')}`
  })
  return `共 ${files.length} 份文件：\n\n${lines.join('\n')}\n\n请按规则分组并输出 JSON。`
}

interface RawPlan {
  groups?: Array<{
    title?: unknown
    action?: unknown
    reason?: unknown
    files?: Array<{ file_id?: unknown; role?: unknown }>
  }>
  notes?: unknown
}

const VALID_ROLES: FileRole[] = ['questions', 'answers', 'combined', 'duplicate']
const VALID_ACTIONS: GroupAction[] = ['pair', 'single', 'skip']

/** 去掉模型偶尔加的 ```json 围栏。 */
function stripFence(s: string): string {
  const m = s.match(/```(?:json)?\s*([\s\S]*?)```/)
  return (m?.[1] ?? s).trim()
}

/**
 * 规划 + 校验。
 *
 * 校验全在代码里做，不靠提示词「请务必覆盖」——70 份这种规模，模型漏一两份是常态，
 * 而漏掉的那份就是「这届的答案册没进流水线」，而且不会有任何报错。所以：
 * 覆盖不完整、重复认领、pair 组结构不对，一律记进 `problems`，由调用方决定是否放行。
 */
export async function planCorpus(
  root: string,
  files: CorpusFile[],
  opts: { maxTokens?: number; onRetry?: (info: { attempt: number; kind: string; delayMs: number }) => void } = {},
): Promise<CorpusPlan> {
  if (files.length === 0) throw new Error('语料目录里没有 PDF')

  const conf = loadConfig('SPLIT')
  const raw = await withTransientRetry(
    () =>
      chat(
        conf,
        [
          { role: 'system', content: CORPUS_PLAN_SYSTEM_PROMPT },
          { role: 'user', content: buildPlanUserPrompt(files) },
        ],
        { json: true, maxTokens: opts.maxTokens ?? 8192 },
      ),
    opts.onRetry ? { onRetry: opts.onRetry } : {},
  )

  let parsed: RawPlan
  try {
    parsed = JSON.parse(repairJsonText(stripFence(raw))) as RawPlan
  } catch (e) {
    throw new LLMError('LLM_BAD_JSON', `规划结果不是合法 JSON：${(e as Error).message}`, { raw: raw.slice(0, 3000) })
  }

  return normalizePlan(root, files, parsed)
}

/** 把模型的自由输出收敛成可执行的计划，并把所有不合规点写进 problems。 */
export function normalizePlan(root: string, files: CorpusFile[], raw: RawPlan): CorpusPlan {
  const byId = new Map(files.map((f) => [f.id, f]))
  const seen = new Map<string, string>() // file_id → 首次出现的组
  const problems: string[] = []
  const groups: CorpusGroupPlan[] = []
  let llmGroups = Array.isArray(raw.groups) ? raw.groups : []
  if (!Array.isArray(raw.groups)) problems.push('模型输出里没有 groups 数组')

  for (let i = 0; i < llmGroups.length; i++) {
    const g = llmGroups[i]!
    const title = typeof g.title === 'string' && g.title.trim() ? g.title.trim() : `组 ${i + 1}`
    const action = VALID_ACTIONS.includes(g.action as GroupAction) ? (g.action as GroupAction) : null
    if (!action) problems.push(`${title}：action 非法（${String(g.action)}）`)

    const planned: PlannedFile[] = []
    for (const f of Array.isArray(g.files) ? g.files : []) {
      const id = typeof f.file_id === 'string' ? f.file_id : ''
      if (!byId.has(id)) {
        // 编造的 id 必须拦：它会让「这组覆盖了 2 份文件」看起来成立，实际一份都没对上
        problems.push(`${title}：文件 ${id || '(空)'} 不在清单里`)
        continue
      }
      const prev = seen.get(id)
      if (prev) {
        problems.push(`${title}：${id} 已被「${prev}」认领，同一份文件不能进两个组`)
        continue
      }
      const role = VALID_ROLES.includes(f.role as FileRole) ? (f.role as FileRole) : null
      if (!role) {
        problems.push(`${title}：${id} 的 role 非法（${String(f.role)}）`)
        continue
      }
      seen.set(id, title)
      planned.push({ file_id: id, role })
    }

    // 结构校验：pair 必须一题一答；single 只能一份。这是「配错就整组答案张冠李戴」的最后一道闸。
    if (action === 'pair') {
      const q = planned.filter((p) => p.role === 'questions').length
      const a = planned.filter((p) => p.role === 'answers').length
      if (q !== 1 || a !== 1) problems.push(`${title}：pair 组需要 1 份 questions + 1 份 answers，实际 ${q} + ${a}`)
    }
    if (action === 'single' && planned.length !== 1) {
      problems.push(`${title}：single 组只能有 1 份文件，实际 ${planned.length}`)
    }

    // needs_vision 由代码算：模型看不见「乱码」，它只看见「乱码」这两个字
    const needsVision = planned.some((p) => {
      const f = byId.get(p.file_id)
      return !!f && f.layer !== 'usable'
    })

    groups.push({
      id: `g${groups.length + 1}`,
      title,
      action: action ?? 'skip',
      files: planned,
      needs_vision: needsVision,
      reason: typeof g.reason === 'string' ? g.reason : '',
    })
  }

  const ungrouped: Array<{ file_id: string; why: string }> = []
  for (const f of files) {
    if (!seen.has(f.id)) ungrouped.push({ file_id: f.id, why: '模型没有把它分进任何组' })
  }
  if (ungrouped.length) {
    // 这是**最容易被忽略的失败**：少一份不会报错，只会让「这届答案册」悄悄缺席
    problems.push(`有 ${ungrouped.length} 份文件没被分组：${ungrouped.map((u) => u.file_id).join('、')}`)
  }

  // ---- 救援：文本层不可读 ≠ 文件残缺 ----
  // 实测：14 届第二次补赛 A/B 两份是纯扫描件（ocr=off 下 0 页 0 字），模型据此判成
  // 「残缺扫描件，不进库」并给了 role=duplicate。它们是真实试卷，只是要走视觉 OCR。
  // 「跳过」是不可逆的决定（这届就没了），所以这条边界由代码守，不信模型。
  const warnings: string[] = []
  const rescued: CorpusGroupPlan[] = []
  for (const g of groups) {
    if (g.action !== 'skip') continue
    const keep: PlannedFile[] = []
    const lift: PlannedFile[] = []
    for (const p of g.files) {
      const f = byId.get(p.file_id)
      if (f && f.layer !== 'usable') lift.push(p)
      else keep.push(p)
    }
    if (!lift.length) continue
    g.files = keep
    for (const p of lift) {
      const f = byId.get(p.file_id)!
      const name = f.rel.replace(/\\/g, '/').split('/').pop() ?? f.rel
      rescued.push({
        id: '',
        title: lift.length > 1 ? `${g.title} · ${name}` : g.title,
        action: 'single',
        files: [{ file_id: p.file_id, role: 'combined' }],
        needs_vision: true,
        reason: `文本层不可读（${f.layer}）→ 按视觉解析，不作为残缺件跳过`,
      })
      warnings.push(`${g.title}：${p.file_id} 被判「跳过」，已改判为视觉解析（${f.layer}）`)
    }
  }

  const finalGroups = [...groups.filter((g) => g.files.length > 0), ...rescued]
  finalGroups.forEach((g, i) => {
    g.id = `g${i + 1}`
  })

  const counted = finalGroups.reduce(
    (acc, g) => {
      const files = g.files.filter((f) => f.role !== 'duplicate').length
      if (g.action === 'pair') acc.pairs++
      else if (g.action === 'single') acc.singles++
      else acc.skipped++
      if (g.needs_vision) acc.needs_vision++
      acc.assigned += files
      return acc
    },
    { pairs: 0, singles: 0, skipped: 0, needs_vision: 0, assigned: 0 },
  )

  return {
    root,
    files,
    groups: finalGroups,
    ungrouped,
    problems,
    warnings,
    stats: {
      files: files.length,
      groups: finalGroups.length,
      pairs: counted.pairs,
      singles: counted.singles,
      skipped: counted.skipped,
      needs_vision: counted.needs_vision,
      rescued: rescued.length,
      llm_calls: 1,
    },
  }
}

/** 计划里每组「该读哪些文件」——给执行层用。skip 组不返回。 */
export function executableGroups(plan: CorpusPlan): CorpusGroupPlan[] {
  return plan.groups.filter((g) => g.action !== 'skip' && g.files.length > 0)
}
