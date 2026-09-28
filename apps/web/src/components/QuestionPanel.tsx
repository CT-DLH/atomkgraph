// 题目面板（模块4）：知识点详情页下方的配套题目卡片。
// 每张卡片点开查看题干/答案/解析；客观题可作答自动批改。UI 使用 shadcn/ui + Tailwind（R2 迁移）。

import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { MarkdownView } from './MarkdownView.js'
import { CommentPanel } from './CommentPanel.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { Textarea } from './ui/textarea.js'
import { Badge } from './ui/badge.js'
import { cn } from '../lib/utils.js'

interface Q {
  question_id: string
  type: string
  content: string
  options: string[]
  answer: string
  analysis: string
  difficulty: number
  diagnosis_hint: string
  pitfall: string
  source: string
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

function QuestionCard({ q, onChanged }: { q: Q; onChanged: () => void }) {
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
  const [eDiff, setEDiff] = useState(q.difficulty)
  const [eDiagnosis, setEDiagnosis] = useState(q.diagnosis_hint ?? '')
  const [ePitfall, setEPitfall] = useState(q.pitfall ?? '')
  const [eOptions, setEOptions] = useState((q.options ?? []).join('\n'))
  const [busy, setBusy] = useState(false)
  const [eErr, setEErr] = useState<string | null>(null)
  const nType = normalizeType(q.type)
  const inline = (q.options ?? []).length === 0 ? splitInlineOptions(q.content) : null

  // R4：题目同样可挂学生提问（待处理数作角标）
  useEffect(() => {
    void api
      .commentCount('question', q.question_id)
      .then((c) => setCommentCount(c.open))
      .catch(() => undefined)
  }, [q.question_id, showComments])
  const opts = (q.options ?? []).length > 0 ? q.options : (inline?.options ?? [])
  const stem = inline ? inline.stem : q.content
  const isChoice = (nType === 'single' || nType === 'multiple') && opts.length > 0
  const autoGradable = nType !== 'short'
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

  const saveEdit = async () => {
    if (!eContent.trim()) {
      setEErr('题干不能为空')
      return
    }
    setBusy(true)
    setEErr(null)
    try {
      await api.updateQuestion(q.question_id, {
        content: eContent,
        answer: eAnswer,
        analysis: eAnalysis,
        difficulty: eDiff,
        diagnosis_hint: eDiagnosis,
        pitfall: ePitfall,
        options: eOptions.split('\n').map((s) => s.trim()).filter(Boolean),
      })
      setEditing(false)
      onChanged()
    } catch (e) {
      setEErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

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
      const r = await api.quizAnswer(q.question_id, answer)
      if (!r.autoGradable) {
        setResult('此题为简答/计算题，需人工判分。请对照下方参考答案。')
      } else {
        setResult(r.correct ? '✅ 回答正确' : '❌ 回答错误')
        if (r.feedback) setResult((s) => `${s}（掌握度 ${r.feedback!.mastery.score}）`)
      }
      setGraded(true)
    } catch (e) {
      setResult('批改失败：' + (e as Error).message)
    }
  }

  return (
    <div className="mb-2 rounded-lg border border-input bg-card">
      <div className="flex items-center gap-2 p-2">
        <span
          onClick={() => setOpen((v) => !v)}
          className="flex flex-1 cursor-pointer items-center gap-2 overflow-hidden"
        >
          <Badge variant="secondary" className="shrink-0">
            {TYPE_LABEL[q.type] ?? TYPE_LABEL[nType] ?? q.type}
          </Badge>
          <span className="shrink-0 text-xs text-muted-foreground">难度 {q.difficulty}</span>
          <span className="flex-1 truncate text-xs text-muted-foreground">
            {stem.replace(/[$\\]/g, '').slice(0, 40)}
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
          className="h-7 px-2 text-xs"
          onClick={() => {
            setEditing((v) => !v)
            setOpen(true)
          }}
        >
          {editing ? '取消' : '编辑'}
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
        <div className="flex flex-col gap-2 border-t border-input p-3">
          <label className="text-xs text-muted-foreground">题干（Markdown，支持公式）</label>
          <Textarea value={eContent} onChange={(e) => setEContent(e.target.value)} rows={4} disabled={busy} />
          <label className="text-xs text-muted-foreground">选项（每行一个，仅选择题；非选择题留空）</label>
          <Textarea value={eOptions} onChange={(e) => setEOptions(e.target.value)} rows={4} placeholder={'选项A的内容\n选项B的内容\n选项C的内容\n选项D的内容'} disabled={busy} />
          <label className="text-xs text-muted-foreground">答案（选择题填选项字母，如 A 或 ABC）</label>
          <Textarea value={eAnswer} onChange={(e) => setEAnswer(e.target.value)} rows={2} disabled={busy} />
          <label className="text-xs text-muted-foreground">解析</label>
          <Textarea value={eAnalysis} onChange={(e) => setEAnalysis(e.target.value)} rows={4} disabled={busy} />
          <label className="text-xs text-muted-foreground">错因预判（答错大概率是什么误区）</label>
          <Textarea value={eDiagnosis} onChange={(e) => setEDiagnosis(e.target.value)} rows={2} disabled={busy} />
          <label className="text-xs text-muted-foreground">易错点提醒</label>
          <Textarea value={ePitfall} onChange={(e) => setEPitfall(e.target.value)} rows={2} disabled={busy} />
          <label className="text-xs text-muted-foreground">难度</label>
          <Input
            type="number"
            min={1}
            max={5}
            value={eDiff}
            onChange={(e) => setEDiff(Number(e.target.value))}
            disabled={busy}
            className="w-24"
          />
          {eErr && <div className="text-xs text-destructive">{eErr}</div>}
          <div className="flex justify-end">
            <Button size="sm" onClick={() => void saveEdit()} disabled={busy}>
              {busy ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      ) : open && (
        <div className="flex flex-col gap-3 border-t border-input p-3">
          <MarkdownView content={stem} />
          {isChoice && (
            <div className="flex flex-col gap-1.5">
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
          {autoGradable && (
            <div className="flex gap-2">
              {!isChoice && (
                <Input
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  placeholder="作答后点批改"
                  disabled={graded}
                  className="h-8 flex-1"
                />
              )}
              <Button size="sm" className="h-8" onClick={() => void submit()} disabled={graded || !answer.trim()}>
                批改
              </Button>
            </div>
          )}
          {result && <div className="text-sm">{result}</div>}
          {graded && result?.includes('错误') && q.diagnosis_hint && (
            <div className="rounded border border-input bg-secondary px-2 py-1 text-xs">
              💡 可能的误区：{q.diagnosis_hint}
            </div>
          )}
          <details className="text-sm">
            <summary className="cursor-pointer text-xs text-muted-foreground">参考答案与解析</summary>
            <div className="mt-2 flex flex-col gap-2">
              <div>
                <strong className="text-sm">答案：</strong>
                <MarkdownView content={q.answer || '（无）'} />
              </div>
              {q.analysis && (
                <div>
                  <strong className="text-sm">解析：</strong>
                  <MarkdownView content={q.analysis} />
                </div>
              )}
              {q.pitfall && (
                <div className="rounded border border-input bg-secondary px-2 py-1 text-xs">
                  ⚠ 易错：{q.pitfall}
                </div>
              )}
            </div>
          </details>
          {showComments && (
            <CommentPanel targetType="question" targetId={q.question_id} onAdopt={() => setEditing(true)} />
          )}
        </div>
      )}
    </div>
  )
}

export function QuestionPanel({ knowledgeId }: { knowledgeId: string }) {
  const [qs, setQs] = useState<Q[]>([])
  const [loaded, setLoaded] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    setLoaded(false)
    void api
      .questionsByKnowledge(knowledgeId)
      .then((d) => {
        setQs(d)
        setLoaded(true)
      })
      .catch(() => setLoaded(true))
  }, [knowledgeId, reloadKey])

  if (!loaded) return null
  return (
    <div className="mt-4">
      <h3 className="mb-2 text-sm font-semibold">配套题目（{qs.length}）</h3>
      {qs.length === 0 ? (
        <div className="text-sm text-muted-foreground">该知识点暂无配套题目</div>
      ) : (
        qs.map((q) => <QuestionCard key={q.question_id} q={q} onChanged={() => setReloadKey((k) => k + 1)} />)
      )}
    </div>
  )
}
