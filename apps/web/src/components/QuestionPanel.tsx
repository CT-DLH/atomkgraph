// 题目面板（模块4）：知识点详情页下方的配套题目卡片。
// 每张卡片点开查看题干/答案/解析；客观题可作答自动批改。

import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { MarkdownView } from './MarkdownView.js'

interface Q {
  question_id: string
  type: string
  content: string
  answer: string
  analysis: string
  difficulty: number
  source: string
}

const TYPE_LABEL: Record<string, string> = {
  judge: '判断题',
  single: '单选题',
  multiple: '多选题',
  short: '简答/计算',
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
  const [busy, setBusy] = useState(false)
  const [eErr, setEErr] = useState<string | null>(null)
  const autoGradable = q.type !== 'short'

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
          <span className="q-type">{TYPE_LABEL[q.type] ?? q.type}</span>
          <span className="q-diff">难度 {q.difficulty}</span>
          <span className="q-preview">{q.content.replace(/[$\\]/g, '').slice(0, 40)}</span>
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
          <label className="editor-label">答案</label>
          <textarea className="editor-textarea" value={eAnswer} onChange={(e) => setEAnswer(e.target.value)} rows={2} disabled={busy} />
          <label className="editor-label">解析</label>
          <textarea className="editor-textarea" value={eAnalysis} onChange={(e) => setEAnalysis(e.target.value)} rows={4} disabled={busy} />
          <label className="editor-label">难度</label>
          <input type="number" min={1} max={5} value={eDiff} onChange={(e) => setEDiff(Number(e.target.value))} disabled={busy} />
          {eErr && <div className="error">{eErr}</div>}
          <div className="editor-actions">
            <button onClick={() => void saveEdit()} disabled={busy}>{busy ? '保存中…' : '保存'}</button>
          </div>
        </div>
      ) : open && (
        <div className="q-body">
          <MarkdownView content={q.content} />
          {autoGradable && (
            <div className="q-answer-row">
              <input
                value={answer}
                onChange={(e) => setAnswer(e.target.value)}
                placeholder="作答后点批改"
                disabled={graded}
              />
              <button onClick={() => void submit()} disabled={graded || !answer.trim()}>
                批改
              </button>
            </div>
          )}
          {!autoGradable && (
            <button onClick={() => setOpen(true) /* 展开即已显示答案 */} style={{ display: 'none' }} />
          )}
          {result && <div className="q-result">{result}</div>}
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
