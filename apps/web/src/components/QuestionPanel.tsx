// 题目面板（模块4）：知识点详情页下方的配套题目卡片。
// 每张卡片点开查看题干/答案/解析；客观题可作答自动批改。

import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { MarkdownView } from './MarkdownView.js'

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
  // 兼容历史导入的类型名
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
      return 'short' // short/essay/comprehensive 等 → 主观题
  }
}

/**
 * 选项兜底解析：当 options 为空但题干内嵌选项（如 “A. xxx\nB. xxx”）时，
 * 从中剥离选项，返回 { stem, options }。无内嵌选项时 options 为空。
 */
function splitInlineOptions(content: string): { stem: string; options: string[] } {
  // 匹配行首的 A. / A、/ (A) / A）等选项标记
  const re = /^\s*[（(]?([A-Ha-h])[)）.、]\s*(.+)$/
  const lines = content.split('\n')
  const opts: string[] = []
  const stemLines: string[] = []
  let inOptions = false
  for (const line of lines) {
    const m = re.exec(line)
    if (m) {
      // 校验字母顺序：选项从 A 开始连续
      const idx = opts.length
      const expected = String.fromCharCode(65 + idx)
      const letter = (m[1] ?? '').toUpperCase()
      if (letter === expected) {
        inOptions = true
        opts.push((m[2] ?? '').trim())
        continue
      }
    }
    if (inOptions) {
      // 选项区块之后的内容归回题干尾部
      stemLines.push(line)
    } else {
      stemLines.push(line)
    }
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
  // 选项：优先用 options 字段；为空则从题干内嵌解析
  const inline = (q.options ?? []).length === 0 ? splitInlineOptions(q.content) : null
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
    <div className="q-card">
      <div className="q-head">
        <span onClick={() => setOpen((v) => !v)} style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, cursor: 'pointer' }}>
          <span className="q-type">{TYPE_LABEL[q.type] ?? TYPE_LABEL[nType] ?? q.type}</span>
          <span className="q-diff">难度 {q.difficulty}</span>
          <span className="q-preview">{stem.replace(/[$\\]/g, '').slice(0, 40)}</span>
          <span className="q-caret">{open ? '▾' : '▸'}</span>
        </span>
        <button className="q-mini-btn" onClick={() => { setEditing((v) => !v); setOpen(true) }}>
          {editing ? '取消' : '编辑'}
        </button>
        <button className="q-mini-btn" onClick={() => void del()}>删除</button>
      </div>
      {editing ? (
        <div className="q-body">
          <label className="editor-label">题干（Markdown，支持公式）</label>
          <textarea className="editor-textarea" value={eContent} onChange={(e) => setEContent(e.target.value)} rows={4} disabled={busy} />
          <label className="editor-label">选项（每行一个，仅选择题；非选择题留空）</label>
          <textarea className="editor-textarea" value={eOptions} onChange={(e) => setEOptions(e.target.value)} rows={4} placeholder={'选项A的内容\n选项B的内容\n选项C的内容\n选项D的内容'} disabled={busy} />
          <label className="editor-label">答案（选择题填选项字母，如 A 或 ABC）</label>
          <textarea className="editor-textarea" value={eAnswer} onChange={(e) => setEAnswer(e.target.value)} rows={2} disabled={busy} />
          <label className="editor-label">解析</label>
          <textarea className="editor-textarea" value={eAnalysis} onChange={(e) => setEAnalysis(e.target.value)} rows={4} disabled={busy} />
          <label className="editor-label">错因预判（答错大概率是什么误区）</label>
          <textarea className="editor-textarea" value={eDiagnosis} onChange={(e) => setEDiagnosis(e.target.value)} rows={2} disabled={busy} />
          <label className="editor-label">易错点提醒</label>
          <textarea className="editor-textarea" value={ePitfall} onChange={(e) => setEPitfall(e.target.value)} rows={2} disabled={busy} />
          <label className="editor-label">难度</label>
          <input type="number" min={1} max={5} value={eDiff} onChange={(e) => setEDiff(Number(e.target.value))} disabled={busy} />
          {eErr && <div className="error">{eErr}</div>}
          <div className="editor-actions">
            <button onClick={() => void saveEdit()} disabled={busy}>{busy ? '保存中…' : '保存'}</button>
          </div>
        </div>
      ) : open && (
        <div className="q-body">
          <MarkdownView content={stem} />
          {isChoice && (
            <div className="q-options">
              {opts.map((opt, i) => {
                const letter = LETTERS[i] ?? String(i + 1)
                const on = picked.has(letter)
                return (
                  <button
                    key={i}
                    type="button"
                    className={`q-option${on ? ' on' : ''}`}
                    onClick={() => togglePick(letter)}
                    disabled={graded}
                  >
                    <span className="q-option-letter">{letter}</span>
                    <span className="q-option-text">
                      <MarkdownView content={opt} />
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {autoGradable && (
            <div className="q-answer-row">
              {!isChoice && (
                <input
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  placeholder="作答后点批改"
                  disabled={graded}
                />
              )}
              <button onClick={() => void submit()} disabled={graded || !answer.trim()}>
                批改
              </button>
            </div>
          )}
          {!autoGradable && (
            <button onClick={() => setOpen(true) /* 展开即已显示答案 */} style={{ display: 'none' }} />
          )}
          {result && <div className="q-result">{result}</div>}
          {graded && result?.includes('错误') && q.diagnosis_hint && (
            <div className="q-diagnosis">💡 可能的误区：{q.diagnosis_hint}</div>
          )}
          <details className="q-detail">
            <summary>参考答案与解析</summary>
            <div className="q-answer">
              <strong>答案：</strong>
              <MarkdownView content={q.answer || '（无）'} />
            </div>
            {q.analysis && (
              <div className="q-analysis">
                <strong>解析：</strong>
                <MarkdownView content={q.analysis} />
              </div>
            )}
            {q.pitfall && (
              <div className="q-pitfall">⚠ 易错：{q.pitfall}</div>
            )}
          </details>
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
    <div className="q-panel">
      <h3 className="q-panel-title">配套题目（{qs.length}）</h3>
      {qs.length === 0 ? (
        <div className="placeholder">该知识点暂无配套题目</div>
      ) : (
        qs.map((q) => <QuestionCard key={q.question_id} q={q} onChanged={() => setReloadKey((k) => k + 1)} />)
      )}
    </div>
  )
}
