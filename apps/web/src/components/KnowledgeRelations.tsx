// 关联关系面板（R27）：详情页里「看得见、改得了、删得掉」的关系清单。
//
// 为什么需要它：此前关系**只能建**——没有编辑接口，也没有删除接口，而详情页
// 连关系列表都不渲染。于是 AI 批量录关系时建错的那条边会永远挂在图上，
// 越积越多，且没有任何界面能发现它。这个面板补的就是「事后修正」这一环。
//
// 设计取舍：
// - **默认折叠**：与邻域小图谱同一条规矩——不点开就不发请求，避免每次打开
//   详情页都打一次后端。
// - **只做「改类型 / 改方向 / 删」三件事**：端点改挂到别的知识点交给
//   `akg_move_knowledge` 的同类逻辑（把边删了重建），界面上塞进一个
//   「把终点换成谁」的选择器，收益远小于复杂度。
// - **删除要二次确认**：边删掉就没有历史版本（关系不入 revision），
//   所以按钮是「删除 → 确认？」两段式，而不是一键消失。
// - **错误就地显示**：后端会把「哪个字段、哪个 ID 错了」说清楚，这里原样
//   呈现，不把它翻译成一句含糊的「操作失败」。

import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, GitCompareArrows, Link2, Loader2, Shuffle, Trash2 } from 'lucide-react'
import { api } from '../api.js'
import { cn } from '../lib/utils.js'
import type { RelationType } from '@atomkgraph/shared'
import { Button } from './ui/button.js'

/** 一条关系及其两端标题（后端 JOIN 后直接给，省掉前端二次查询）。 */
interface RelationRow {
  relation_id: string
  source_id: string
  target_id: string
  relation_type: RelationType
  weight: number
  source_title: string
  target_title: string
}

const TYPE_LABEL: Record<RelationType, string> = {
  prerequisite: '前置',
  related: '相关',
  confusable: '易混',
}

const TYPE_ORDER: RelationType[] = ['prerequisite', 'related', 'confusable']

export function KnowledgeRelations({
  knowledgeId,
  onJump,
}: {
  knowledgeId: string
  onJump: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<RelationRow[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [confirmId, setConfirmId] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await api.relationsByKnowledge(knowledgeId)
      setRows(list as unknown as RelationRow[])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setRows([])
    } finally {
      setLoading(false)
    }
  }, [knowledgeId])

  // 切节点时把面板状态清干净，否则会短暂显示上一个节点的关系
  useEffect(() => {
    setRows(null)
    setError('')
    setConfirmId('')
    if (open) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knowledgeId])

  useEffect(() => {
    if (open && rows === null && !loading) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const changeType = async (r: RelationRow, next: RelationType) => {
    setBusyId(r.relation_id)
    setError('')
    try {
      await api.updateRelation(r.relation_id, { relation_type: next })
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId('')
    }
  }

  const flip = async (r: RelationRow) => {
    setBusyId(r.relation_id)
    setError('')
    try {
      // 一次请求里同时换两端；后端先算好终态再校验，不会因为中间态自环而误拒
      await api.updateRelation(r.relation_id, {
        source_id: r.target_id,
        target_id: r.source_id,
      })
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId('')
    }
  }

  const remove = async (r: RelationRow) => {
    setBusyId(r.relation_id)
    setError('')
    try {
      await api.deleteRelation(r.relation_id)
      setConfirmId('')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId('')
    }
  }

  const toggle = () => {
    setOpen((v) => !v)
  }

  return (
    <div className="detail-relations" data-knowledge-relations>
      <button
        type="button"
        className="relations-toggle"
        onClick={toggle}
        data-relations-toggle
        aria-expanded={open}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Link2 size={14} />
        <span>关联关系</span>
        {rows !== null && !loading && (
          <span className="relations-count" data-relations-count={rows.length}>
            {rows.length}
          </span>
        )}
      </button>

      {open && (
        <div className="relations-body">
          {loading && (
            <div className="relations-empty">
              <Loader2 size={13} className="animate-spin" /> 加载中…
            </div>
          )}

          {/* ⚠️ 错误横幅**不能**顶掉列表：此前 `!error && rows.length > 0` 的写法
              会在一次失败操作后把整个清单藏掉，用户看到一句错误、没有任何可点的行，
              连「重试」的入口都没有（变异测试 U3 逼出来的真问题）。现在错误与列表
              并存——每个操作开始时都会清错误，点任意按钮即为重试。 */}
          {!loading && error && <div className="relations-error">{error}</div>}

          {!loading && !error && rows !== null && rows.length === 0 && (
            <div className="relations-empty">
              暂无关联关系。可用 <code>akg_create_relation</code> 建立前置 / 相关 / 易混关系。
            </div>
          )}

          {!loading && rows !== null && rows.length > 0 && (
            <ul className="relations-list">
              {rows.map((r) => {
                // 从当前节点的视角描述这条边：对端是谁、方向朝哪
                const outgoing = r.source_id === knowledgeId
                const otherId = outgoing ? r.target_id : r.source_id
                const otherTitle = outgoing ? r.target_title : r.source_title
                const busy = busyId === r.relation_id
                return (
                  <li key={r.relation_id} className="relation-row" data-relation-row={r.relation_id}>
                    <span
                      className={cn(
                        'relation-type',
                        r.relation_type === 'prerequisite' && 'is-prereq',
                        r.relation_type === 'confusable' && 'is-conf',
                      )}
                      title={TYPE_LABEL[r.relation_type] ?? r.relation_type}
                      data-relation-type={r.relation_type}
                    >
                      {TYPE_LABEL[r.relation_type] ?? r.relation_type}
                    </span>
                    <span className="relation-peer" data-relation-peer={otherId}>
                      <button
                        type="button"
                        className="relation-link"
                        onClick={() => onJump(otherId)}
                        title={`跳转到「${otherTitle}」`}
                      >
                        {otherTitle}
                      </button>
                    </span>
                    <span className="relation-dir" title={outgoing ? '当前节点是起点' : '当前节点是终点'}>
                      {outgoing ? '→ 出边' : '← 入边'}
                    </span>

                    <span className="relation-actions">
                      {/* 改类型：三个互斥的小按钮，比下拉框少一次点击 */}
                      {TYPE_ORDER.map((t) => (
                        <Button
                          key={t}
                          variant={r.relation_type === t ? 'default' : 'ghost'}
                          size="sm"
                          className="relation-btn"
                          disabled={busy || r.relation_type === t}
                          onClick={() => void changeType(r, t)}
                          title={`改为「${TYPE_LABEL[t]}」`}
                          data-relation-type-btn={t}
                        >
                          {TYPE_LABEL[t]}
                        </Button>
                      ))}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="relation-btn"
                        disabled={busy}
                        onClick={() => void flip(r)}
                        title="翻转这条边的方向"
                        data-relation-flip
                      >
                        {busy ? <Loader2 size={13} className="animate-spin" /> : <Shuffle size={13} />}
                      </Button>
                      {confirmId === r.relation_id ? (
                        <>
                          <Button
                            variant="destructive"
                            size="sm"
                            className="relation-btn"
                            disabled={busy}
                            onClick={() => void remove(r)}
                            data-relation-confirm
                          >
                            确认删除
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="relation-btn"
                            onClick={() => setConfirmId('')}
                            data-relation-cancel
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="relation-btn"
                          disabled={busy}
                          onClick={() => setConfirmId(r.relation_id)}
                          title="删除这条关系"
                          data-relation-delete
                        >
                          <Trash2 size={13} />
                        </Button>
                      )}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}

          {!loading && rows !== null && rows.length > 0 && (
            <div className="relations-hint">
              <GitCompareArrows size={12} />{' '}
              prerequisite 读作「起点是终点的前置/依据」；删除不可恢复，但可重建（建关系幂等）。
            </div>
          )}
        </div>
      )}
    </div>
  )
}
