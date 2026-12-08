// 题目面板（模块4）：知识点详情页下方的配套题目卡片。
// 每张卡片点开查看题干/答案/解析；客观题可作答自动批改。UI 使用 shadcn/ui + Tailwind（R2 迁移）。
//
// R19 三处改动：
// 1. 折叠行概述 —— 优先用 AI 生成的一句话考点概述（`summary`），没有才回退到智能截断；
// 2. 易错点 / 错因预判改走 MarkdownView —— 这两处正文里的 $...$ 以前原样显示不渲染；
// 3. 一题多解 —— 答案 1 块 + 解析 N 块，各自折叠（多选题型的「答案」与「解析」一眼可分）。
//
// R29 一题多问：`sub_questions` 非空时，题干下方渲染各小问，**每个小问的答案/解析各自折叠**。
// 与「一题多解」正交（可嵌套：某个小问自己也可能有多种解法）。
//
// R41 一题多问的判分：每个小问可以有**分值**，客观小问（`isGradableSub`）逐问作答、
// **按分折算**——得分率 ≥ `SUB_PASS_RATIO`(0.6) 算整题「对」，再走原有 SM-2；
// 主观小问既不计分也不参与折算（只记录作答）。分值回退三级：小问 `score` →
// 母题 `full_score` 按小问数均分 → 每题 1 分。
// 所有分值/判分口径来自 `@atomkgraph/shared/subquestions`，与后端 `gradeSubQuestions`
// 是**同一份实现**——两边各写一份必然漂成「页面显示能判分、提交后却永远判错」。
//
// R42 题目就地编辑：去掉「编辑 / 保存」按钮——**点题干即进入编辑，离开编辑器自动保存**，
// 与知识点详情页（点标题即改、正文失焦即存）同一套手感。Esc / 「取消」放弃本次改动；
// 没有实质改动就不发 PATCH（每次写都会留一条修订记录，别为「点进去又点出来」留痕）。

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { QuestionAnalysis, SubQuestion, MasteryFlag } from '@atomkgraph/shared'
import { MASTERY_FLAG_LABELS } from '@atomkgraph/shared'
import {
  gradableTotalScore,
  isGradableSub,
  normalizeSubScore,
  resolveSubScores,
  subDisplayLabel,
  subQuestionType,
  SUB_PASS_RATIO,
  totalSubScore,
} from '@atomkgraph/shared'
import { api } from '../api.js'
import { MarkdownView } from './MarkdownView.js'
import { CommentPanel } from './CommentPanel.js'
import { QuestionKnowledgeGraph } from './QuestionKnowledgeGraph.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { DIFFICULTY_HINT, difficultyLabel } from '../lib/difficulty.js'
import { Textarea } from './ui/textarea.js'
import { Badge } from './ui/badge.js'
import { cn } from '../lib/utils.js'
import { summarizeStem } from '../lib/stem.js'
import { useOutsideCommit } from '../lib/inline.js'

interface Q {
  question_id: string
  type: string
  content: string
  options: string[]
  answer: string
  analysis: string
  summary: string
  analyses: QuestionAnalysis[]
  /** R29：一题多问的各小问；空数组 = 普通单问题。 */
  sub_questions: SubQuestion[]
  /** R41：母题满分（一题多问时给没写 score 的小问做均分；0 = 未声明，各小问按 1 分等权）。 */
  full_score: number
  difficulty: number
  diagnosis_hint: string
  pitfall: string
  source: string
  /** R20：来源说明（如「高数期末卷 A·第 3 题」）。 */
  source_detail: string
  /** R23：该题关联的知识点 ID（概念题 1 个、综合题多个）——「关联知识点」图的数据源。 */
  relate_knowledge_ids: string[]
  /** v25 手动掌握度标记：空串 = 未标记 */
  mastery_flag?: string
}

/** R20：一次作答记录。 */
interface Attempt {
  attempt_id: string
  answer: string
  correct: boolean | null
  grade: number | null
  duration: number
  create_time: string
}

const TYPE_LABEL: Record<string, string> = {
  judge: '判断题',
  single: '单选题',
  multiple: '多选题',
  short: '简答/计算',
  choice: '单选题',
  single_choice: '单选题',
  multi_choice: '多选题',
  tf: '判断题',
  essay: '问答题',
  comprehensive: '综合题',
}

/** 解析块的中文序号（最多到十，超出退回阿拉伯数字）。 */
const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']

/**
 * R41：单个小问的批改明细（与后端 `SubGradeDetail` 同形）。
 *
 * 前端自己声明而不从 core 引：web 不依赖 core（那会把 better-sqlite3 之类的
 * Node 依赖拖进浏览器构建）。字段名与 `/api/quiz/answer` 的响应对齐。
 */
interface SubGradeDetail {
  label: string
  gradable: boolean
  score: number
  earned: number
  correct: boolean | null
  got: string
  expected: string
}

/** 分值展示：最多两位小数并去掉尾随 0（100 分 3 问的均分值不该显示成 33.333333333333336）。 */
function fmtScore(n: number): string {
  if (!Number.isFinite(n)) return '0'
  return String(Math.round(n * 100) / 100)
}

/** 标准答案展示：判断题的 true/false 换成「正确/错误」，其余原样（与作答按钮文案一致）。 */
function fmtExpected(gradableIsJudge: boolean, raw: string): string {
  if (!gradableIsJudge) return raw || '（无）'
  if (raw === 'true') return '正确'
  if (raw === 'false') return '错误'
  return raw || '（无）'
}

/**
 * R41：作答历史的展示。一题多问存的是结构化作答 JSON，原样显示是一串
 * `{"(1)":"A","(2)":"2x-2"}`，读不出来——这里摊平成「(1) A · (2) 2x-2」。
 * 解析失败（普通纯文本作答）就按原文返回。
 */
function fmtAttemptAnswer(raw: string): string {
  const s = (raw ?? '').trim()
  if (!s.startsWith('{') && !s.startsWith('[')) return s
  try {
    const v = JSON.parse(s) as unknown
    if (Array.isArray(v)) return v.map((x, i) => `(${i + 1}) ${String(x ?? '')}`).join(' · ')
    if (v && typeof v === 'object') {
      return Object.entries(v as Record<string, unknown>)
        .map(([k, x]) => `${k} ${String(x ?? '')}`)
        .join(' · ')
    }
  } catch {
    /* 不是 JSON，按原文显示 */
  }
  return s
}

/** 作答时间戳 → 「8/12 14:03」（作答历史里用，省空间）。 */
function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 归一化题型：把历史导入的类型名映射到内部标准类型。 */
function normalizeType(t: string): 'judge' | 'single' | 'multiple' | 'short' {
  switch (t) {
    case 'judge':
    case 'tf':
      return 'judge'
    case 'multiple':
    case 'multi_choice':
      return 'multiple'
    case 'single':
    case 'choice':
    case 'single_choice':
      return 'single'
    default:
      return 'short'
  }
}

/**
 * 选项兜底解析：当 options 为空但题干内嵌选项（如 “A. xxx\nB. xxx”）时，
 * 从中剥离选项，返回 { stem, options }。无内嵌选项时 options 为空。
 */
function splitInlineOptions(content: string): { stem: string; options: string[] } {
  const re = /^\s*[（(]?([A-Ha-h])[)）.、]\s*(.+)$/
  const lines = content.split('\n')
  const opts: string[] = []
  const stemLines: string[] = []
  let inOptions = false
  for (const line of lines) {
    const m = re.exec(line)
    if (m) {
      const idx = opts.length
      const expected = String.fromCharCode(65 + idx)
      const letter = (m[1] ?? '').toUpperCase()
      if (letter === expected) {
        inOptions = true
        opts.push((m[2] ?? '').trim())
        continue
      }
    }
    stemLines.push(line)
  }
  if (opts.length >= 2) {
    return { stem: stemLines.join('\n').trim(), options: opts }
  }
  return { stem: content, options: [] }
}

/**
 * 一个可折叠的内容块（答案 / 解析N / …）。**默认折叠**，点击标题展开。
 * `block` 落到 `data-block` 上，便于浏览器端验证脚本精确定位。
 */
function FoldBlock({
  block,
  label,
  children,
  accent,
}: {
  block: string
  label: string
  children: ReactNode
  accent?: boolean
}) {
  const [shown, setShown] = useState(false)
  return (
    <div className="rounded border border-input" data-block={block}>
      <button
        type="button"
        aria-expanded={shown}
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-accent"
        onClick={() => setShown((v) => !v)}
      >
        <span className={cn('font-medium', accent && 'text-primary')}>{label}</span>
        <span className="ml-auto text-muted-foreground">{shown ? '▾' : '▸'}</span>
      </button>
      {shown && <div className="border-t border-input px-2 py-2">{children}</div>}
    </div>
  )
}

/**
 * R41：一题多问的小问列表 —— **可逐问作答**（R29 时是纯只读的）。
 *
 * 设计要点：
 * - 每个小问自成一块，**答案与各条解析各自折叠**——「解析直接对应每个小题」正是 R29 的出发点；
 * - `label` 为空才按顺序补 `(1)`、`(2)`：AI 写 `①②` / `I.` 时不能被强行改成圆括号编号，
 *   否则与题干里的交叉引用（「由 (1) 可知」）对不上。判分**按这个标号对齐作答**，
 *   所以渲染、提交、判分必须共用 `subDisplayLabel`（shared 里那份唯一实现）；
 * - 只有 `isGradableSub` 的小问才渲染「可点选/可自动判分」的控件：单选多选给选项按钮、
 *   判断题给对/错按钮、无选项的客观题给单行输入；
 * - **主观小问给多行输入但标明「需自评」**：它不计分、不参与折算，若也给成可点选按钮
 *   或显示得分，会让人误以为答对就加分；
 * - 分值来自 `resolveSubScores`，与后端 `gradeSubQuestions` 同一份实现。
 */
function SubQuestionList({
  subs,
  fullScore,
  answers,
  onAnswer,
  graded,
  details,
}: {
  subs: SubQuestion[]
  fullScore: number
  /** 作答：键 = 显示标号（`subDisplayLabel`），值 = 该问作答。 */
  answers: Record<string, string>
  onAnswer: (label: string, value: string) => void
  /** 已提交过：控件全部禁用，防止改答案却看不到新结果。 */
  graded: boolean
  /** 批改明细（未提交或后端未返回时为 null）。 */
  details: SubGradeDetail[] | null
}) {
  if (subs.length === 0) return null
  const scores = resolveSubScores(subs, fullScore)
  const total = totalSubScore(subs, fullScore)
  const gradableTotal = gradableTotalScore(subs, fullScore)
  return (
    <div className="flex flex-col gap-2" data-sub-questions={subs.length}>
      {/* 分值口径写在明面上：用户要能看出「这题为什么是 8 分」以及主观小问为何不计分 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground" data-sub-score-summary>
        <span>
          一题多问 · {subs.length} 问 · 共 {fmtScore(total)} 分
        </span>
        {gradableTotal !== total && (
          <span title="主观小问不计分，也不参与按比例折算">
            可自动判分 {fmtScore(gradableTotal)} 分（主观小问需自评）
          </span>
        )}
        {gradableTotal > 0 && (
          <span title={`可判分部分得分率达到 ${Math.round(SUB_PASS_RATIO * 100)}% 即算整题答对`}>
            判定线 {Math.round(SUB_PASS_RATIO * 100)}%
          </span>
        )}
      </div>
      {subs.map((sq, i) => {
        const label = subDisplayLabel(sq, i)
        const score = scores[i] ?? 0
        const gradable = isGradableSub(sq)
        const st = subQuestionType(sq)
        const isJudgeSub = st === 'judge'
        const opts = sq.options ?? []
        const value = answers[label] ?? ''
        const detail = details?.[i]
        // 客观小问里「有选项」才点选；没选项（判断题、或漏填选项的题）走按钮/输入框
        const pickable = gradable && (st === 'single' || st === 'multiple') && opts.length > 0
        const chosen = new Set(
          st === 'multiple' ? value.toUpperCase().split('') : [value.toUpperCase()],
        )
        const toggle = (letter: string) => {
          if (st === 'multiple') {
            const next = new Set(chosen)
            if (next.has(letter)) next.delete(letter)
            else next.add(letter)
            onAnswer(label, [...next].sort().join(''))
          } else {
            onAnswer(label, letter)
          }
        }
        const blocks: QuestionAnalysis[] =
          (sq.analyses ?? []).length > 0
            ? sq.analyses!
            : sq.analysis
              ? [{ title: '', content: sq.analysis }]
              : []
        return (
          <div
            key={i}
            className="flex flex-col gap-2 rounded-md border border-input bg-secondary/30 p-2"
            data-sub-question={i}
          >
            <div className="flex items-start gap-2">
              <span className="shrink-0 text-xs font-semibold text-primary" data-sub-label>
                {label}
              </span>
              <div className="min-w-0 flex-1">
                <MarkdownView content={sq.content} />
              </div>
              <span
                className="shrink-0 rounded bg-secondary px-1.5 text-[10px] text-muted-foreground"
                data-sub-score={score}
                title={gradable ? '本问可自动判分' : '主观小问：不计分，也不参与折算'}
              >
                {fmtScore(score)} 分{gradable ? '' : '·需自评'}
              </span>
            </div>

            {/* 可点选的选项：R29 时这里是一串只读文本，用户根本没法作答 */}
            {pickable && (
              <div className="flex flex-col gap-1 pl-4" data-sub-options={opts.length}>
                {opts.map((opt, j) => {
                  const letter = 'ABCDEFGH'[j] ?? String(j + 1)
                  const on = chosen.has(letter)
                  return (
                    <button
                      key={j}
                      type="button"
                      className={cn(
                        'flex items-start gap-2 rounded-md border border-input px-2 py-1 text-left text-sm hover:bg-accent disabled:opacity-70',
                        on && 'border-primary bg-primary/10',
                      )}
                      onClick={() => toggle(letter)}
                      disabled={graded}
                      data-sub-choice={`${i}-${letter}`}
                    >
                      <span className="shrink-0 font-medium">{letter}</span>
                      <span className="min-w-0 flex-1">
                        <MarkdownView content={opt} />
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
            {/* 有选项但不可点选（如缺答案 → 判不出分）：选项仍要显示出来，
                否则页面上会只剩题干，用户连选了什么都看不见 */}
            {!pickable && opts.length > 0 && (
              <div className="flex flex-col gap-1 pl-4" data-sub-options={opts.length}>
                {opts.map((opt, j) => (
                  <div key={j} className="flex items-start gap-1.5 text-sm">
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {'ABCDEFGH'[j] ?? String(j + 1)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <MarkdownView content={opt} />
                    </span>
                  </div>
                ))}
              </div>
            )}
            {/* 没选项的客观题（判断题/漏填选项）：仍要能作答，否则「可判分」是空话 */}
            {gradable && !pickable && isJudgeSub && (
              <div className="flex gap-2 pl-4">
                {(['true', 'false'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={cn(
                      'rounded-md border border-input px-3 py-1 text-sm hover:bg-accent disabled:opacity-70',
                      value.toLowerCase() === v && 'border-primary bg-primary/10',
                    )}
                    onClick={() => onAnswer(label, v)}
                    disabled={graded}
                    data-sub-judge={`${i}-${v}`}
                  >
                    {v === 'true' ? '✓ 正确' : '✗ 错误'}
                  </button>
                ))}
              </div>
            )}
            {gradable && !pickable && !isJudgeSub && (
              <Input
                value={value}
                onChange={(e) => onAnswer(label, e.target.value)}
                placeholder="本问作答（写完点下方批改）"
                disabled={graded}
                className="ml-4 h-8 w-auto text-sm"
                data-sub-input={i}
              />
            )}
            {/* 主观小问：只记录，不计分 —— 所以是文本域并明确标注 */}
            {!gradable && (
              <Textarea
                value={value}
                onChange={(e) => onAnswer(label, e.target.value)}
                rows={2}
                placeholder="本问作答（主观题，仅记录，不计分）"
                disabled={graded}
                className="ml-4 text-sm"
                data-sub-input={i}
              />
            )}

            {/* 批改回显：只对可判分小问给分数；主观小问明确「不计分」 */}
            {detail &&
              (detail.gradable ? (
                <div className="flex flex-wrap items-center gap-2 pl-4 text-xs" data-sub-result={i}>
                  <span className={detail.correct ? 'text-primary' : 'text-destructive'}>
                    {detail.correct ? '✅' : '❌'} {fmtScore(detail.earned)}/{fmtScore(detail.score)} 分
                  </span>
                  {!detail.correct && (
                    <span className="text-muted-foreground">
                      正确答案：{fmtExpected(isJudgeSub, detail.expected)}
                    </span>
                  )}
                </div>
              ) : (
                <div className="pl-4 text-xs text-muted-foreground" data-sub-result={i}>
                  主观小问，不计分（请对照下方本问答案自评）
                </div>
              ))}

            {sq.answer && (
              <FoldBlock block={`sub-${i}-answer`} label="答案" accent>
                <MarkdownView content={sq.answer} />
              </FoldBlock>
            )}
            {blocks.map((b, j) => (
              <FoldBlock
                key={j}
                block={`sub-${i}-analysis-${j}`}
                label={
                  b.title.trim() ||
                  (blocks.length > 1 ? `解析${CN_NUM[j] ?? String(j + 1)}` : '解析')
                }
              >
                <MarkdownView content={b.content} />
              </FoldBlock>
            ))}
          </div>
        )
      })}
    </div>
  )
}

/**
 * R29：小问的**编辑态**。与 `SubQuestion` 唯一差别是 `options` 在编辑器里是「每行一个」的
 * 多行文本（`string[]` 放进 Textarea 要来回 join/split，容易在用户输入中间态上抖动）。
 * `type` / `analyses` 作为**透传**字段保留：本轮编辑器不编辑它们，但保存时必须原样带回，
 * 否则改一次标签就把该小问的多解法冲掉了。
 *
 * R41：`score` 也是字符串（输入框的中间态「3.」不能变成 NaN）；空 = 未写，交给母题均分。
 */
interface SubEdit {
  label: string
  content: string
  options: string
  answer: string
  analysis: string
  score: string
  type?: SubQuestion['type']
  analyses: QuestionAnalysis[]
}

function subToEdit(sq: SubQuestion): SubEdit {
  return {
    label: sq.label ?? '',
    content: sq.content ?? '',
    options: (sq.options ?? []).join('\n'),
    answer: sq.answer ?? '',
    analysis: sq.analysis ?? '',
    score: sq.score !== undefined ? String(sq.score) : '',
    ...(sq.type !== undefined ? { type: sq.type } : {}),
    analyses: sq.analyses ?? [],
  }
}

function editToSub(s: SubEdit): SubQuestion {
  const options = s.options
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
  // R41：0 / 负数 / 非数字一律当作「没写」，交给母题均分兜底——与后端
  // normalizeSubScore 同一条规则（一个 0 分小问会让满分虚低，静默把折算口径带偏）。
  const score = normalizeSubScore(s.score)
  return {
    label: s.label.trim(),
    content: s.content,
    ...(score !== undefined ? { score } : {}),
    ...(s.type !== undefined ? { type: s.type } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(s.answer.trim() ? { answer: s.answer } : {}),
    // 与母题同一条规则：有多解就清空单解析，避免「两处都有内容、谁生效」的歧义
    ...(s.analyses.length > 0
      ? { analysis: '', analyses: s.analyses }
      : { analysis: s.analysis }),
  }
}

/**
 * 单张题目卡片。
 *
 * R61：**导出**给 `QuestionLibrary` 复用——题库视图不新写一套题目渲染，
 * 那会立刻和已有的公式 / 挖空 / 小问判分逻辑漂移（本项目已经在判分口径上
 * 踩过一次：R41 的注释原话是「两边各写一份必然漂成『页面显示能判分、
 * 提交后却永远判错』」）。
 */
export function QuestionCard({
  q,
  onChanged,
  onJump,
  onAnswered,
  onMarkMastery,
}: {
  q: Q
  onChanged: () => void
  /** R23：点「关联知识点」图上的节点 → 跳转该知识点详情。 */
  onJump?: (id: string) => void
  /**
   * 提交作答成功后的回调。题库列表用它刷新「已作答」集合，让卡片即时变色；
   * 详情页不传，行为不变。
   */
  onAnswered?: () => void
  /**
   * 手动标记掌握度的回调。题库列表传它，点卡片上的标记按钮可循环
   * 「未标记 → 不熟练 → 不会 → 未标记」；详情页不传，不显示标记按钮。
   */
  onMarkMastery?: (flag: MasteryFlag | '') => void
}) {
  const [open, setOpen] = useState(false)
  const [answer, setAnswer] = useState('')
  const [result, setResult] = useState<string | null>(null)
  const [graded, setGraded] = useState(false)
  const [editing, setEditing] = useState(false)
  const [showComments, setShowComments] = useState(false)
  const [commentCount, setCommentCount] = useState(0)
  const [eContent, setEContent] = useState(q.content)
  const [eAnswer, setEAnswer] = useState(q.answer)
  const [eAnalysis, setEAnalysis] = useState(q.analysis)
  const [eAnalyses, setEAnalyses] = useState<QuestionAnalysis[]>(q.analyses ?? [])
  const [eDiff, setEDiff] = useState(q.difficulty)
  const [eDiagnosis, setEDiagnosis] = useState(q.diagnosis_hint ?? '')
  const [ePitfall, setEPitfall] = useState(q.pitfall ?? '')
  const [eSourceDetail, setESourceDetail] = useState(q.source_detail ?? '')
  const [eOptions, setEOptions] = useState((q.options ?? []).join('\n'))
  const [eSubs, setESubs] = useState<SubEdit[]>((q.sub_questions ?? []).map(subToEdit))
  const [busy, setBusy] = useState(false)
  const [eErr, setEErr] = useState<string | null>(null)
  /** R42：编辑区容器——焦点离开它即保存（「失焦保存」）。 */
  const editBoxRef = useRef<HTMLDivElement | null>(null)
  /**
   * R42：保存中标志（ref 版）。
   *
   * 「点卡片外」与「失焦」在同一个动作里会各触发一次保存；state 的 `busy` 要等重渲染
   * 才生效，挡不住同一帧里的第二次调用——用 ref 才能真去重，否则一次编辑落两条修订。
   */
  const savingRef = useRef(false)
  /** 编辑态第一个输入框（题干）：进入编辑时自动聚焦，省一次点击。 */
  const contentRef = useRef<HTMLTextAreaElement | null>(null)
  // R19：AI 概述（生成后立即反映到折叠行）
  const [summary, setSummary] = useState(q.summary ?? '')
  const [sumBusy, setSumBusy] = useState(false)
  const [sumErr, setSumErr] = useState<string | null>(null)
  // R20：作答历史（同一道题可以反复做，每次留痕）
  const [attempts, setAttempts] = useState<Attempt[]>([])
  const [attemptTotal, setAttemptTotal] = useState(0)
  const [attemptNo, setAttemptNo] = useState(0)
  // R41：一题多问的逐问作答（键 = 显示标号）与批改明细
  const [subAnswers, setSubAnswers] = useState<Record<string, string>>({})
  const [subDetails, setSubDetails] = useState<SubGradeDetail[] | null>(null)
  const [eFullScore, setEFullScore] = useState(q.full_score ?? 0)
  const nType = normalizeType(q.type)
  const inline = (q.options ?? []).length === 0 ? splitInlineOptions(q.content) : null

  /** R42：把各编辑草稿重置回服务端的当前值（切题、取消编辑时用）。 */
  const resetEditDrafts = useCallback(() => {
    setEContent(q.content)
    setEAnswer(q.answer)
    setEAnalysis(q.analysis)
    setEAnalyses(q.analyses ?? [])
    setEDiff(q.difficulty)
    setEDiagnosis(q.diagnosis_hint ?? '')
    setEPitfall(q.pitfall ?? '')
    setEOptions((q.options ?? []).join('\n'))
    setESubs((q.sub_questions ?? []).map(subToEdit))
    setEFullScore(q.full_score ?? 0)
    setSummary(q.summary ?? '')
    setESourceDetail(q.source_detail ?? '')
  }, [q])

  // 切题时才重置编辑态：onChanged() 后 q 是新对象但 id 未变，
  // 若无条件同步会把用户正在输入的内容覆盖掉。
  useEffect(() => {
    resetEditDrafts()
    setAttemptNo(0)
    // R41：换题时清空逐问作答与批改回显，否则上一题的作答会挂到新题的小问上
    setSubAnswers({})
    setSubDetails(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.question_id])

  /** 拉取该题的作答历史（失败不影响答题主流程）。 */
  const loadAttempts = useCallback(async () => {
    try {
      const r = await api.questionAttempts(q.question_id)
      setAttempts(r.attempts)
      setAttemptTotal(r.total)
    } catch {
      /* 历史是增强信息，拉不到就不显示 */
    }
  }, [q.question_id])

  useEffect(() => {
    void loadAttempts()
  }, [loadAttempts])

  // R4：题目同样可挂学生提问（待处理数作角标）。
  //
  // 刻意**等卡片展开再拉**：这是每张题目卡片都会发的请求（详情页预览 3 张 +
  // 列表若干张），折叠时那个角标根本看不见，白付 N 次查询。
  // 点「学生提问」按钮会同时 `setOpen(true)`（见下方 onClick），所以角标不会缺数。
  useEffect(() => {
    if (!open && !showComments) return
    void api
      .commentCount('question', q.question_id)
      .then((c) => setCommentCount(c.open))
      .catch(() => undefined)
  }, [q.question_id, open, showComments])
  const opts = (q.options ?? []).length > 0 ? q.options : (inline?.options ?? [])
  const stem = inline ? inline.stem : q.content
  const subs = q.sub_questions ?? []
  const hasSubs = subs.length > 0
  // 有小问时母题的选项是「公共条件」的一部分，不该渲染成可点选的作答按钮——
  // 作答对象是各小问，母题选项点了既不知道算哪一问的分，也判不出来。
  const isChoice = (nType === 'single' || nType === 'multiple') && opts.length > 0 && !hasSubs
  /**
   * R41：可判分 = 一题多问时「至少有一个客观小问」，否则看母题题型。
   *
   * R29 时这里写的是 `nType !== 'short' && !hasSubs`（一题多问一律不判分），
   * 因为小问没有分值，无法把「对两问错一问」折算成对错；R41 给了分值、
   * 按得分率判定后这条限制不再成立。
   */
  const subGradable = hasSubs && subs.some(isGradableSub)
  const autoGradable = hasSubs ? subGradable : nType !== 'short'
  /** 是否已填作答（决定批改/记录按钮能否点）。 */
  const answered = hasSubs
    ? Object.values(subAnswers).some((v) => v.trim().length > 0)
    : answer.trim().length > 0
  const LETTERS = 'ABCDEFGH'
  const picked = new Set(
    nType === 'multiple' ? answer.toUpperCase().split('') : [answer.toUpperCase()],
  )
  const togglePick = (letter: string) => {
    if (graded) return
    if (nType === 'multiple') {
      const next = new Set(picked)
      if (next.has(letter)) next.delete(letter)
      else next.add(letter)
      setAnswer([...next].sort().join(''))
    } else {
      setAnswer(letter)
    }
  }

  /**
   * 解析块：优先用一题多解的 `analyses`；
   * 没有则把单解析 `analysis` 当作唯一一块（旧数据与手工录入都走这条）。
   */
  const analysisBlocks: QuestionAnalysis[] =
    (q.analyses ?? []).length > 0
      ? q.analyses
      : q.analysis
        ? [{ title: '', content: q.analysis }]
        : []
  const blockLabel = (b: QuestionAnalysis, i: number): string =>
    b.title.trim() || (analysisBlocks.length > 1 ? `解析${CN_NUM[i] ?? String(i + 1)}` : '解析')

  const genSummary = async () => {
    setSumBusy(true)
    setSumErr(null)
    try {
      const r = await api.generateQuestionSummary(q.question_id)
      if (r.summary) {
        setSummary(r.summary)
        onChanged()
      }
    } catch (e) {
      setSumErr((e as Error).message)
    } finally {
      setSumBusy(false)
    }
  }

  /**
   * R42：当前草稿对应的 PATCH 载荷。
   *
   * 既用于真正提交，也作为「有没有实质改动」的比对基准——两处共用一个函数，
   * 才不会出现「判断说没改、提交却写进了东西」或反过来的错位。
   */
  const buildPatch = () => {
    const kept = eAnalyses
      .map((a) => ({ title: a.title.trim(), content: a.content }))
      .filter((a) => a.title.length > 0 || a.content.trim().length > 0)
    // R29：空内容的小问直接丢弃——与后端 normalizeSubQuestions 的过滤规则一致，
    // 否则编辑器里点了「+ 添加小问」却没填，保存后服务端静默丢掉，用户会以为没保存成功。
    const keptSubs = eSubs
      .map(editToSub)
      .filter((s) => s.content.trim().length > 0 || (s.options?.length ?? 0) > 0)
    return {
      content: eContent,
      answer: eAnswer,
      // 一题多解启用时清空单解析字段，避免「两处都有内容、谁生效」的歧义；全部删光则退回单解析。
      analysis: kept.length > 0 ? '' : eAnalysis,
      analyses: kept,
      summary,
      difficulty: eDiff,
      diagnosis_hint: eDiagnosis,
      pitfall: ePitfall,
      source_detail: eSourceDetail,
      options: eOptions.split('\n').map((s) => s.trim()).filter(Boolean),
      sub_questions: keptSubs,
      // R41：母题满分（只在一题多问时参与分摊）
      full_score: eFullScore,
    }
  }

  /** R42：服务端当前值对应的同构载荷；与 buildPatch() 逐字段比对即知有没有改动。 */
  const baselinePatch = () => {
    const kept = (q.analyses ?? [])
      .map((a) => ({ title: a.title.trim(), content: a.content }))
      .filter((a) => a.title.length > 0 || a.content.trim().length > 0)
    const keptSubs = (q.sub_questions ?? [])
      .map(subToEdit)
      .map(editToSub)
      .filter((s) => s.content.trim().length > 0 || (s.options?.length ?? 0) > 0)
    return {
      content: q.content,
      answer: q.answer,
      analysis: kept.length > 0 ? '' : q.analysis,
      analyses: kept,
      summary: q.summary ?? '',
      difficulty: q.difficulty,
      diagnosis_hint: q.diagnosis_hint ?? '',
      pitfall: q.pitfall ?? '',
      source_detail: q.source_detail ?? '',
      options: (q.options ?? []).slice(),
      sub_questions: keptSubs,
      full_score: q.full_score ?? 0,
    }
  }

  /** R42：进入编辑——点题干即可，聚焦到题干框省一次点击。 */
  const startEdit = () => {
    setOpen(true)
    setEditing(true)
    requestAnimationFrame(() => contentRef.current?.focus())
  }

  /** R42：放弃本次改动（Esc）。 */
  const cancelEdit = () => {
    setEditing(false)
    setEErr(null)
    resetEditDrafts()
  }

  /**
   * R42：保存。没有实质改动就直接退出，不发 PATCH——
   * 每次写都会留一条修订记录，别为「点进去又点出来」留痕。
   */
  const saveEdit = async () => {
    // 已在保存中就别再发一次：一次「点卡片外」会同时触发 mousedown 与 blur，
    // 两次都调到这里；state 的 busy 要等重渲染才生效、挡不住同一帧的第二次调用，
    // 用 ref 才能真去重（否则一次编辑会落两条 PATCH / 两条修订）。
    if (savingRef.current) return
    if (JSON.stringify(buildPatch()) === JSON.stringify(baselinePatch())) {
      setEditing(false)
      return
    }
    if (!eContent.trim()) {
      setEErr('题干不能为空')
      return
    }
    savingRef.current = true
    setBusy(true)
    setEErr(null)
    try {
      await api.updateQuestion(q.question_id, buildPatch())
      setEditing(false)
      onChanged()
    } catch (e) {
      setEErr((e as Error).message)
    } finally {
      savingRef.current = false
      setBusy(false)
    }
  }

  // R42 / R55：点编辑区以外任意处即保存（等同「失焦保存」）。
  // 监听与「调用最新一帧的 saveEdit」的转发都收进 `useOutsideCommit`——
  // 与知识点标题、可视化标题共用同一套「失焦提交」机制。
  useOutsideCommit({ active: editing, boxRef: editBoxRef, onCommit: () => void saveEdit() })

  const del = async () => {
    if (!window.confirm('确定删除这道题？（软删除，可恢复）')) return
    try {
      await api.removeQuestion(q.question_id)
      onChanged()
    } catch (e) {
      setEErr((e as Error).message)
    }
  }

  const submit = async () => {
    try {
      // R41：一题多问交**结构化作答** `{ "(1)": "A", "(2)": "2x-2" }`——后端按同一套
      // `subDisplayLabel` 对齐各小问。交纯文本也能落库，但解析不出各小问，
      // 只会退化成「不可判分」（不报错、也判不出对错，最难查的那种）。
      const payload = hasSubs ? JSON.stringify(subAnswers) : answer
      const r = await api.quizAnswer(q.question_id, payload)
      setSubDetails(r.subs ?? null)
      if (!r.autoGradable) {
        setResult(
          hasSubs
            ? '本题没有可自动判分的客观小问（或作答无法解析），需人工判分。请对照下方参考答案。'
            : '此题为简答/计算题，需人工判分。请对照下方参考答案。',
        )
      } else {
        // 一题多问把得分摊开说：「得分 2/5（40%）· ❌ 回答错误」
        const head =
          hasSubs && r.total != null && r.total > 0
            ? `得分 ${fmtScore(r.earned ?? 0)}/${fmtScore(r.total)}（${Math.round((r.ratio ?? 0) * 100)}%）· `
            : ''
        setResult(head + (r.correct ? '✅ 回答正确' : '❌ 回答错误'))
        if (r.feedback) setResult((s) => `${s}（掌握度 ${r.feedback!.mastery.score}）`)
      }
      setGraded(true)
      setAttemptNo(r.attempt_no ?? 0)
      void loadAttempts()
      // 题库列表据此把这张卡片立刻标成「已作答」，不必等整页刷新
      onAnswered?.()
    } catch (e) {
      setResult('批改失败：' + (e as Error).message)
    }
  }

  /** R20：再做一次 —— 清空作答与批改态，但**保留**历史记录。 */
  const retry = () => {
    setAnswer('')
    setSubAnswers({})
    setSubDetails(null)
    setGraded(false)
    setResult(null)
  }

  // 折叠行：AI 概述优先，没有才做智能截断
  const headline = summary.trim() || summarizeStem(stem)

  return (
    <div className="mb-2 rounded-lg border border-input bg-card" data-question-card={q.question_id}>
      <div className="flex items-center gap-2 p-2">
        <span
          onClick={() => setOpen((v) => !v)}
          className="flex flex-1 cursor-pointer items-center gap-2 overflow-hidden"
        >
          <Badge variant="secondary" className="shrink-0">
            {TYPE_LABEL[q.type] ?? TYPE_LABEL[nType] ?? q.type}
          </Badge>
          <span className="shrink-0 text-xs text-muted-foreground" title={DIFFICULTY_HINT}>
            难度 {q.difficulty}·{difficultyLabel(q.difficulty)}
          </span>
          {/* R41：一题多问在折叠行就标出「几问、可判分多少分」，不必展开才知道有分值 */}
          {hasSubs && (
            <span
              className="shrink-0 rounded bg-secondary px-1.5 text-[10px] text-muted-foreground"
              data-question-score
              title="一题多问：可自动判分的分值合计 / 小问数（主观小问不计分）"
            >
              {subs.length} 问 · {fmtScore(gradableTotalScore(subs, q.full_score ?? 0))} 分
            </span>
          )}
          {q.source_detail && (
            <span
              className="max-w-[180px] shrink-0 truncate rounded bg-secondary px-1.5 text-[10px] text-muted-foreground"
              title={`来源：${q.source_detail}`}
              data-source-detail
            >
              {q.source_detail}
            </span>
          )}
          {q.mastery_flag !== undefined && onMarkMastery && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[10px] shrink-0"
              onClick={() => {
                const next =
                  q.mastery_flag === '' ? 'unfamiliar' : q.mastery_flag === 'unfamiliar' ? 'weak' : ''
                void onMarkMastery(next)
              }}
              title="循环标记：未标记 → 不熟练 → 不会 → 未标记"
            >
              {q.mastery_flag
                ? MASTERY_FLAG_LABELS[q.mastery_flag as MasteryFlag]
                : '未标记'}
            </Button>
          )}
          <span
            className="flex-1 truncate text-xs text-muted-foreground"
            data-question-headline={summary.trim() ? 'summary' : 'truncated'}
            title={headline}
          >
            {headline}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{open ? '▾' : '▸'}</span>
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={() => {
            setShowComments((v) => !v)
            setOpen(true)
          }}
          title="模拟学生针对本题提问"
        >
          学生提问{commentCount > 0 ? ` (${commentCount})` : ''}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs text-destructive"
          onClick={() => void del()}
        >
          删除
        </Button>
      </div>
      {editing ? (
        <div
          ref={editBoxRef}
          data-inline-edit
          className="flex flex-col gap-2 border-t border-input p-3"
          onKeyDown={(e) => {
            // Esc 放弃本次改动：与知识点标题行内编辑同一套键位
            if (e.key === 'Escape') {
              e.preventDefault()
              cancelEdit()
            }
          }}
        >
          <div className="flex items-center gap-2 text-xs text-muted-foreground" data-inline-edit-hint>
            <span className="flex-1">点击卡片外任意处保存，Esc 放弃</span>
            <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => cancelEdit()} disabled={busy}>
              取消
            </Button>
          </div>
          <label className="text-xs text-muted-foreground">
            题干（Markdown，支持公式）。选择题的选项请填到下面的选项框，不要写在题干里
          </label>
          <Textarea
            ref={contentRef}
            value={eContent}
            onChange={(e) => setEContent(e.target.value)}
            rows={4}
            disabled={busy}
            data-inline-edit-content
          />
          <label className="text-xs text-muted-foreground">
            选项（每行一个；只填内容，不要带 A. 前缀。非选择题留空）
          </label>
          <Textarea value={eOptions} onChange={(e) => setEOptions(e.target.value)} rows={4} placeholder={'选项A的内容\n选项B的内容\n选项C的内容\n选项D的内容'} disabled={busy} />

          {/* R29 一题多问：题干只放公共条件，各小问在这里逐条录入。
              与下面「一题多解」是两个正交维度，所以刻意分成两个区块，避免又混在一起。 */}
          <div className="flex flex-col gap-2 rounded border border-input p-2" data-sub-editor>
            <div className="text-xs text-muted-foreground">
              一题多问（{eSubs.length} 个小问）——题干只放公共条件，各小问填在这里，
              每个小问自带答案/解析，展示时逐问折叠。不是「一题多解」，别混用。
              <br />
              判分：客观小问（有选项或是判断题、且填了答案）自动判分并按「分值」折算；
              主观小问只记录、不计分。分值留空 = 由下面的「本题满分」均分。
            </div>
            {eSubs.map((s, i) => (
              <div key={i} className="flex flex-col gap-1 rounded border border-input p-2" data-sub-edit-row={i}>
                <div className="flex items-center gap-2">
                  <Input
                    value={s.label}
                    placeholder={`标号（可空，默认 (${i + 1})；也可写 ①）`}
                    className="h-7 w-32 shrink-0 text-xs"
                    disabled={busy}
                    onChange={(e) =>
                      setESubs((list) => list.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))
                    }
                  />
                  {/* R41：小问分值。留空 = 按母题满分均分（母题也没填则每题 1 分）；
                      主观小问（无选项且答案不是 A/B 这类）不参与折算，填了也不计分。 */}
                  <Input
                    type="number"
                    min={0}
                    step={1}
                    value={s.score}
                    placeholder="分值"
                    title="本问分值；留空 = 均由母题满分均分（母题也没填则每题 1 分）"
                    className="h-7 w-20 shrink-0 text-xs"
                    disabled={busy}
                    data-sub-edit-score={i}
                    onChange={(e) =>
                      setESubs((list) => list.map((x, j) => (j === i ? { ...x, score: e.target.value } : x)))
                    }
                  />
                  <span className="flex-1 text-xs text-muted-foreground">第 {i + 1} 小问</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-destructive"
                    disabled={busy}
                    onClick={() => setESubs((list) => list.filter((_, j) => j !== i))}
                  >
                    移除
                  </Button>
                </div>
                <Textarea
                  value={s.content}
                  rows={2}
                  placeholder="本问的提问内容（不要重复上面的公共题干）"
                  disabled={busy}
                  onChange={(e) =>
                    setESubs((list) => list.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))
                  }
                />
                <Textarea
                  value={s.options}
                  rows={2}
                  placeholder="本问选项（每行一个，只填内容不带 A. 前缀；非选择题留空）"
                  disabled={busy}
                  onChange={(e) =>
                    setESubs((list) => list.map((x, j) => (j === i ? { ...x, options: e.target.value } : x)))
                  }
                />
                <Textarea
                  value={s.answer}
                  rows={2}
                  placeholder="本问答案（支持 $公式$）"
                  disabled={busy}
                  onChange={(e) =>
                    setESubs((list) => list.map((x, j) => (j === i ? { ...x, answer: e.target.value } : x)))
                  }
                />
                {s.analyses.length > 0 ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="flex-1">该小问含 {s.analyses.length} 种解法（保留不变）</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={busy}
                      onClick={() =>
                        setESubs((list) =>
                          list.map((x, j) =>
                            j === i
                              ? {
                                  ...x,
                                  analysis: x.analyses.map((a) => a.content).filter(Boolean).join('\n\n'),
                                  analyses: [],
                                }
                              : x,
                          ),
                        )
                      }
                    >
                      合并为单解析
                    </Button>
                  </div>
                ) : (
                  <Textarea
                    value={s.analysis}
                    rows={2}
                    placeholder="本问解析（Markdown，支持 $公式$）"
                    disabled={busy}
                    onChange={(e) =>
                      setESubs((list) => list.map((x, j) => (j === i ? { ...x, analysis: e.target.value } : x)))
                    }
                  />
                )}
              </div>
            ))}
            <div>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                disabled={busy}
                onClick={() =>
                  setESubs((list) => [
                    ...list,
                    { label: '', content: '', options: '', answer: '', analysis: '', score: '', analyses: [] },
                  ])
                }
              >
                + 添加小问
              </Button>
            </div>
          </div>
          <label className="text-xs text-muted-foreground">
            {hasSubs
              ? '总答案（可空——答案都在上面各小问里，只有整题级结论时才填）'
              : '答案（选择题填选项字母，如 A 或 ABC）'}
          </label>
          <Textarea value={eAnswer} onChange={(e) => setEAnswer(e.target.value)} rows={2} disabled={busy} />

          {eAnalyses.length === 0 ? (
            <>
              <label className="text-xs text-muted-foreground">
                {hasSubs ? '总解析（可空，放通法思路/总述，不抢占各小问的解析）' : '解析'}
              </label>
              <Textarea value={eAnalysis} onChange={(e) => setEAnalysis(e.target.value)} rows={4} disabled={busy} />
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={busy}
                  onClick={() => setEAnalyses([{ title: '', content: eAnalysis }])}
                >
                  + 拆分为多解法（一题多解）
                </Button>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2 rounded border border-input p-2">
              <div className="text-xs text-muted-foreground">
                一题多解（{eAnalyses.length} 种解法，各自成块折叠展示）
              </div>
              {eAnalyses.map((a, i) => (
                <div key={i} className="flex flex-col gap-1 rounded border border-input p-2">
                  <div className="flex items-center gap-2">
                    <Input
                      value={a.title}
                      placeholder={`解法${CN_NUM[i] ?? i + 1}的名称（可空，如「利用对称性」）`}
                      className="h-7 flex-1 text-xs"
                      disabled={busy}
                      onChange={(e) =>
                        setEAnalyses((list) =>
                          list.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)),
                        )
                      }
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-destructive"
                      disabled={busy}
                      onClick={() => setEAnalyses((list) => list.filter((_, j) => j !== i))}
                    >
                      移除
                    </Button>
                  </div>
                  <Textarea
                    value={a.content}
                    rows={3}
                    placeholder="解法正文（Markdown，支持 $公式$）"
                    disabled={busy}
                    onChange={(e) =>
                      setEAnalyses((list) =>
                        list.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)),
                      )
                    }
                  />
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={busy}
                  onClick={() => setEAnalyses((list) => [...list, { title: '', content: '' }])}
                >
                  + 添加解法
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={busy}
                  onClick={() => {
                    setEAnalysis(eAnalyses.map((x) => x.content).filter(Boolean).join('\n\n'))
                    setEAnalyses([])
                  }}
                >
                  合并为单解析
                </Button>
              </div>
            </div>
          )}

          <label className="text-xs text-muted-foreground">错因预判（答错大概率是什么误区）</label>
          <Textarea value={eDiagnosis} onChange={(e) => setEDiagnosis(e.target.value)} rows={2} disabled={busy} />
          <label className="text-xs text-muted-foreground">易错点提醒（支持 $公式$）</label>
          <Textarea value={ePitfall} onChange={(e) => setEPitfall(e.target.value)} rows={2} disabled={busy} />
          <label className="text-xs text-muted-foreground">
            来源（如「高数期末卷 A·第 3 题」「AI 生成」，可空）
          </label>
          <Input
            value={eSourceDetail}
            onChange={(e) => setESourceDetail(e.target.value)}
            placeholder="这题从哪来的"
            disabled={busy}
          />
          <label className="text-xs text-muted-foreground" title={DIFFICULTY_HINT}>
            难度（0-1，越大越简单）
          </label>
          <Input
            type="number"
            min={0}
            max={1}
            step={0.05}
            value={eDiff}
            title={DIFFICULTY_HINT}
            onChange={(e) => setEDiff(Number(e.target.value))}
            disabled={busy}
            className="w-24"
          />
          {/* R41：母题满分。与上面的「难度」是两个维度——那是得分期望比例（0-1），
              这是「这道大题共多少分」。只在有一题多问且小问没写分值时参与判分。 */}
          <label className="text-xs text-muted-foreground">
            本题满分（仅一题多问时用于分摊各小问分值；0 = 未声明，按每题 1 分等权）
          </label>
          <Input
            type="number"
            min={0}
            step={1}
            value={eFullScore}
            onChange={(e) => {
              // 空串 / 中间态（如「-」）不能直接 Number() → NaN，JSON.stringify 会把 NaN 变 null
              const n = Number(e.target.value)
              setEFullScore(e.target.value.trim() && Number.isFinite(n) ? n : 0)
            }}
            disabled={busy}
            className="w-24"
            data-full-score
          />
          {eErr && <div className="text-xs text-destructive">{eErr}</div>}
          {busy && <div className="text-xs text-muted-foreground">保存中…</div>}
        </div>
      ) : open && (
        <div className="flex flex-col gap-3 border-t border-input p-3">
          {/* R42：题干即编辑入口——点它进入编辑，跟知识点标题「点一下就能改」同一套手感。
              只包题干，不包下面的作答控件，否则点选项/输入框会误触发编辑。 */}
          <div
            data-question-stem
            role="button"
            tabIndex={0}
            title="点击编辑题干（失焦/点卡片外自动保存）"
            onClick={startEdit}
            className="cursor-text rounded-md transition-colors hover:bg-accent/40"
          >
            <MarkdownView content={stem} />
          </div>
          {/* R29/R41：一题多问 —— 公共题干之后逐问展开，每问自带作答控件 + 答案/解析折叠 */}
          <SubQuestionList
            subs={subs}
            fullScore={q.full_score ?? 0}
            answers={subAnswers}
            onAnswer={(label, value) => setSubAnswers((m) => ({ ...m, [label]: value }))}
            graded={graded}
            details={subDetails}
          />
          {isChoice && (
            <div className="flex flex-col gap-1.5" data-answer-options={opts.length}>
              {opts.map((opt, i) => {
                const letter = LETTERS[i] ?? String(i + 1)
                const on = picked.has(letter)
                return (
                  <button
                    key={i}
                    type="button"
                    className={cn(
                      'flex items-start gap-2 rounded-md border border-input px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-70',
                      on && 'border-primary bg-primary/10',
                    )}
                    onClick={() => togglePick(letter)}
                    disabled={graded}
                  >
                    <span className="shrink-0 font-medium">{letter}</span>
                    <span className="flex-1">
                      <MarkdownView content={opt} />
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {/* R20：客观题批改；简答/计算题也能作答——只记录、不自动判分。
              R41：一题多问的作答控件在各小问里（SubQuestionList），这里只剩提交按钮。
              做过一次后出现「再做一次」，历史记录保留。 */}
          <div className="flex gap-2">
            {!isChoice && !hasSubs && (
              <Input
                value={answer}
                onChange={(e) => setAnswer(e.target.value)}
                placeholder={autoGradable ? '作答后点批改' : '写下你的解答（仅记录，不自动判分）'}
                disabled={graded}
                className="h-8 flex-1"
              />
            )}
            <Button
              size="sm"
              className="h-8"
              onClick={() => void submit()}
              disabled={graded || !answered}
              data-submit
            >
              {autoGradable ? '批改' : '记录作答'}
            </Button>
            {graded && (
              <Button size="sm" variant="outline" className="h-8" onClick={retry} data-retry>
                再做一次
              </Button>
            )}
          </div>
          {result && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span data-quiz-result>{result}</span>
              {attemptNo > 0 && (
                <span className="text-xs text-muted-foreground" data-attempt-no>
                  第 {attemptNo} 次作答
                </span>
              )}
            </div>
          )}
          {graded && result?.includes('错误') && q.diagnosis_hint && (
            <div className="flex items-start gap-1.5 rounded border border-input bg-secondary px-2 py-1 text-xs">
              <span className="shrink-0">💡 可能的误区</span>
              <div className="md-inline min-w-0 flex-1">
                <MarkdownView content={q.diagnosis_hint} />
              </div>
            </div>
          )}

          {/* R19：概述（AI 生成，折叠行优先显示它） */}
          <div className="flex items-center gap-2" data-ai-summary>
            <span className="shrink-0 text-xs text-muted-foreground">概述</span>
            <span className="flex-1 truncate text-xs" title={headline}>
              {summary.trim() || '（未生成，折叠行暂用题干截断）'}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-6 shrink-0 px-2 text-xs"
              onClick={() => void genSummary()}
              disabled={sumBusy}
            >
              {sumBusy ? '生成中…' : summary.trim() ? '重新生成' : '✨ AI 生成'}
            </Button>
          </div>
          {sumErr && <div className="text-xs text-destructive">{sumErr}</div>}

          {/* R19：答案 1 块 + 解析 N 块，**各自默认折叠**，折叠标题即可区分答案与解析
              R29：有一题多问时母题答案改叫「总答案」；没有总答案就整块不渲染
              （否则「答案：（无）」会和上面各小问的答案自相矛盾）。 */}
          <div className="flex flex-col gap-2">
            {(!hasSubs || q.answer.trim().length > 0) && (
              <FoldBlock block="answer" label={hasSubs ? '总答案' : '答案'} accent>
                <MarkdownView content={q.answer || '（无）'} />
              </FoldBlock>
            )}
            {analysisBlocks.map((b, i) => (
              <FoldBlock
                key={i}
                block={`analysis-${i}`}
                label={hasSubs ? b.title.trim() || '总解析' : blockLabel(b, i)}
              >
                <MarkdownView content={b.content} />
              </FoldBlock>
            ))}
          </div>

          {/* 易错点：常显提示（不折叠），内容改走 MarkdownView 以便渲染 $公式$ */}
          {q.pitfall && (
            <div
              className="flex items-start gap-1.5 rounded border border-input bg-secondary px-2 py-1 text-xs"
              data-pitfall
            >
              <span className="shrink-0">⚠ 易错</span>
              <div className="md-inline min-w-0 flex-1">
                <MarkdownView content={q.pitfall} />
              </div>
            </div>
          )}

          {/* R23：关联知识点图 —— 综合题一眼看出跨了几个考点，概念题就是一条连线。
              放在答案/解析之后：它是题目的「元信息」，不该抢在作答之前剧透。 */}
          <QuestionKnowledgeGraph knowledgeIds={q.relate_knowledge_ids ?? []} onJump={onJump} />

          {/* R61-P5：变式题族 —— 「这道题还有几道变式」。
              整合变式的目的不只是展示，而是让用户知道「同族只该练一道」
              （练迁移不练记忆）。折叠默认收起，不抢版面。 */}
          <VariantFamilyBlock questionId={q.question_id} />

          {/* R20：作答历史（做过几次 / 每次填了什么、对不对、花了多久） */}
          {attemptTotal > 0 && (
            <FoldBlock block="attempts" label={`作答历史（${attemptTotal} 次）`}>
              <div className="flex flex-col gap-1.5" data-attempts>
                {attempts.map((a) => (
                  <div key={a.attempt_id} className="flex items-start gap-2 text-xs">
                    <span className="shrink-0" title={a.correct === null ? '未判分' : a.correct ? '正确' : '错误'}>
                      {a.correct === true ? '✅' : a.correct === false ? '❌' : '—'}
                    </span>
                    <span className="shrink-0 text-muted-foreground">{fmtTime(a.create_time)}</span>
                    {a.grade != null && (
                      <span className="shrink-0 text-muted-foreground">grade {a.grade}</span>
                    )}
                    {a.duration > 0 && (
                      <span className="shrink-0 text-muted-foreground">{a.duration}s</span>
                    )}
                    <span className="min-w-0 flex-1 truncate" title={a.answer}>
                      {fmtAttemptAnswer(a.answer) || '（空）'}
                    </span>
                  </div>
                ))}
                {attemptTotal > attempts.length && (
                  <div className="text-xs text-muted-foreground">
                    仅显示最近 {attempts.length} 次，共 {attemptTotal} 次
                  </div>
                )}
              </div>
            </FoldBlock>
          )}

          {showComments && (
            <CommentPanel targetType="question" targetId={q.question_id} onAdopt={() => setEditing(true)} />
          )}
        </div>
      )}
    </div>
  )
}

/**
 * R61：详情页默认只显示前 N 条配套题。
 *
 * 为什么是 3：实测单节点挂题数分布为 1→143、2→74、3→32、4→63、5→5、
 * 6→4、7→4、9→1、10→2——**94% 的节点 ≤5 题**，3 条能让绝大多数节点
 * 不必点「查看全部」。剩下那 76 个节点（4 题以上）才是这个上限真正服务的人。
 *
 * 排序由**后端**给定（`compareQuestions`：基础 → 综合按关联数升序 → 未关联），
 * 前端**不再二次排序**——二次排序是漂移的源头（详情页前 3 条与题库视图前 3 条
 * 不一致，用户不知道信哪个）。
 */
const KNOWLEDGE_PREVIEW_LIMIT = 3

/**
 * R61-P5：变式题族块。
 *
 * 显示「这道题属于哪个族、族里还有哪几道」。三种情形都要能说清：
 *   · 自己是**根** → 「本族有 N 道变式」
 *   · 自己是**变式** → 「原题是…」+ 同族其它变式
 *   · **没有族** → 整块不渲染（绝大多题如此，不占版面）
 *
 * 为什么值得显示：用户看到「这几道其实是同一族的变式」才能理解
 * 「为什么抽题时只出一道」——不显示的话，去重行为看起来像丢了题。
 */
function VariantFamilyBlock({ questionId }: { questionId: string }) {
  const [fam, setFam] = useState<{
    role: 'root' | 'variant'
    root_id: string
    rootTitle: string
    others: Array<{ question_id: string; title: string; via: string }>
  } | null>(null)

  useEffect(() => {
    let alive = true
    void api
      .questionVariants(questionId)
      .then((r) => {
        if (!alive) return
        if (!r.family) {
          setFam(null)
          return
        }
        const others =
          r.role === 'root'
            ? // 自己是根 → 列出全部变式
              r.family.variants.map((v) => ({
                question_id: v.question_id,
                title: v.title,
                via: v.via,
              }))
            : // 自己是变式 → 列出「原题 + 同族其它变式」（排除自己）
              [
                { question_id: r.family.root_id, title: r.family.root_title, via: 'root' },
                ...r.family.variants
                  .filter((v) => v.question_id !== questionId)
                  .map((v) => ({ question_id: v.question_id, title: v.title, via: v.via })),
              ]
        setFam({
          role: r.role,
          root_id: r.root_id,
          rootTitle: r.family.root_title,
          others,
        })
      })
      .catch(() => setFam(null))
    return () => {
      alive = false
    }
  }, [questionId])

  if (!fam || fam.others.length === 0) return null

  const VIA_LABEL: Record<string, string> = {
    root: '原题',
    source_text: '来源标注',
    ai: 'AI 判定',
    manual: '手工',
    skeleton: '骨架匹配',
    unknown: '未知',
  }

  return (
    <FoldBlock
      block="variants"
      label={`变式题族（${fam.others.length + 1} 道${fam.role === 'variant' ? ' · 本题是变式' : ''}）`}
    >
      <div className="flex flex-col gap-1" data-variant-family>
        <div className="text-[11px] text-muted-foreground">
          同族题只会在抽题时出**一道**（练迁移不练记忆）。下面是同族的其它题：
        </div>
        {fam.others.map((o) => (
          <div key={o.question_id} className="flex items-start gap-2 text-xs">
            <span className="shrink-0 rounded border border-input px-1 text-[10px] text-muted-foreground">
              {VIA_LABEL[o.via] ?? o.via}
            </span>
            <span className="min-w-0 flex-1" title={o.title}>
              {o.title}
            </span>
          </div>
        ))}
      </div>
    </FoldBlock>
  )
}

export function QuestionPanel({
  knowledgeId,
  onJump,
  onOpenLibrary,
}: {
  knowledgeId: string
  /** R23：题目卡片里「关联知识点」图的节点点击 → 跳转到该知识点详情。 */
  onJump?: (id: string) => void
  /** R61：点「查看全部」→ 跳到题库视图并预设范围为本节点。 */
  onOpenLibrary?: (knowledgeId: string) => void
}) {
  const [qs, setQs] = useState<Q[]>([])
  /** R61：符合过滤条件的**总数**（不只是本页条数）。 */
  const [total, setTotal] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [sumBusy, setSumBusy] = useState(false)
  const [sumMsg, setSumMsg] = useState<string | null>(null)
  /**
   * 是否连同**子孙节点**的题目一起列出。
   *
   * 默认关闭（只看本节点）；但题目通常挂在叶子节点上，在父节点（如「操作系统」）
   * 直接查会返回空——这时打开开关即可。选择持久化到 localStorage，
   * 因为这是「怎么看题」的偏好，不该每次进详情页都重设。
   */
  const [includeSubtree, setIncludeSubtree] = useState<boolean>(() => {
    try {
      return localStorage.getItem('akg-q-subtree') === '1'
    } catch {
      return false
    }
  })
  const toggleSubtree = () => {
    setIncludeSubtree((v) => {
      const next = !v
      try {
        localStorage.setItem('akg-q-subtree', next ? '1' : '0')
      } catch {
        /* 隐私模式下 localStorage 可能不可用，忽略 */
      }
      return next
    })
  }

  useEffect(() => {
    setLoaded(false)
    void api
      .questionsByKnowledge(knowledgeId, {
        subtree: includeSubtree,
        limit: KNOWLEDGE_PREVIEW_LIMIT,
        withTotal: true,
      })
      .then((d) => {
        // 后端在 `with_total=1` 时回 `{items,total,has_more}`；否则回裸数组。
        // 两种形状都接住，避免「少传一个参数」变成页面白屏。
        if (Array.isArray(d)) {
          setQs(d)
          setTotal(d.length)
        } else {
          setQs(d.items)
          setTotal(d.total)
        }
        setLoaded(true)
      })
      .catch(() => setLoaded(true))
  }, [knowledgeId, reloadKey, includeSubtree])

  /** R19：一键给本知识点的全部题目补齐 AI 概述（已有概述的自动跳过）。 */
  const genAll = async () => {
    setSumBusy(true)
    setSumMsg(null)
    try {
      const r = await api.generateQuestionSummaries({ knowledge_id: knowledgeId })
      setSumMsg(`已生成 ${r.generated} 条（跳过 ${r.skipped} 条已有关联概述的）${r.failed ? `，失败 ${r.failed}` : ''}`)
      setReloadKey((k) => k + 1)
    } catch (e) {
      setSumMsg('生成失败：' + (e as Error).message)
    } finally {
      setSumBusy(false)
    }
  }

  if (!loaded) return null
  return (
    <div className="mt-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">
          配套题目（{total}
          {/* 只显示前 N 条时点明「本页几条 / 共几条」，否则用户会把 3 当成总数 */}
          {total > qs.length ? ` · 显示前 ${qs.length}` : ''}）
        </h3>
        <label
          className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
          title="打开后连同子孙知识点的题目一起列出（题目通常挂在叶子节点上，父节点直接查会为空）"
        >
          <input
            type="checkbox"
            className="h-3.5 w-3.5 cursor-pointer accent-primary"
            checked={includeSubtree}
            onChange={toggleSubtree}
          />
          含子节点
        </label>
        {/* R61：超过预览上限时给出口，跳到题库视图并**预设范围为本节点**——
            不让用户过去再手选一次范围。 */}
        {total > qs.length && onOpenLibrary && (
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => onOpenLibrary(knowledgeId)}
            title="在题库视图里查看全部配套题（按基础题优先排序，可按卷/按知识点切换）"
          >
            查看全部 {total} 条 →
          </Button>
        )}
        {qs.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => void genAll()}
            disabled={sumBusy}
            title="为下方尚无概述的题目批量生成一句话考点概述（需后端配置 LLM）"
          >
            {sumBusy ? '生成中…' : '✨ 批量生成概述'}
          </Button>
        )}
      </div>
      {sumMsg && <div className="mb-2 text-xs text-muted-foreground">{sumMsg}</div>}
      {qs.length === 0 ? (
        <div className="text-sm text-muted-foreground">该知识点暂无配套题目</div>
      ) : (
        <>
          {/* 提示排序口径：与题库视图同一套（`compareQuestions`），不是另一套 */}
          <div className="mb-1 text-[11px] text-muted-foreground">
            按「基础题优先 → 综合题（关联知识点少的在前）」排序
          </div>
          {qs.map((q) => (
            <QuestionCard
              key={q.question_id}
              q={q}
              onChanged={() => setReloadKey((k) => k + 1)}
              onJump={onJump}
            />
          ))}
        </>
      )}
    </div>
  )
}
