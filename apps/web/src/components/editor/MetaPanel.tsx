// 元信息折叠面板（R15）：把「父节点 / 难度 / 权重 / 标签」收进一个默认折叠的抽屉。
//
// 设计动机：阅读界面应当是「内容优先」。旧版 KnowledgeEditor 一进来就把
// 标题输入框、父节点下拉、类型/难度/权重数字框、一整片标签复选框全铺在正文上方，
// 读一篇文章要先划过半屏表单——这是典型的工具思维，不是阅读思维。
//
// 现在：正文即页面主体，元信息 99% 的时间不需要看，收进 <details>；
// 真要调整时展开，改完即走（每个控件失焦/变更即保存，无「保存」按钮）。

import { useEffect, useMemo, useState } from 'react'
import { ChevronRight, ImagePlus, Loader2 } from 'lucide-react'
import type { Knowledge, KnowledgeNavNode, Tag } from '@atomkgraph/shared'
import { normalizeReferences } from '@atomkgraph/shared'
import { api, uploadImage } from '../../api.js'
import { Input } from '../ui/input.js'
import { Textarea } from '../ui/textarea.js'
import { cn } from '../../lib/utils.js'
import { DIFFICULTY_HINT, difficultyLabel } from '../../lib/difficulty.js'
import { useCommitOnBlur } from '../../lib/inline.js'

const LABEL = 'text-xs text-muted-foreground'

export interface MetaPatch {
  difficulty?: number
  weight?: number
  tag_ids?: string[]
  parent_id?: string | null
  /** R24 参考文献（整体替换：传 `[]` 即清空）。 */
  references?: string[]
}

export function MetaPanel({
  knowledge,
  allTags,
  onPatch,
  onInsertImage,
  saving,
}: {
  knowledge: Knowledge
  allTags: Tag[]
  /** 单项元信息变更 → 立即持久化（由父组件合并 patch 后 PATCH）。 */
  onPatch: (patch: MetaPatch) => void
  /** 图片上传完成后把 Markdown 插进正文（由父组件插到编辑器光标处）。 */
  onInsertImage?: (url: string, alt: string) => void
  /** 是否有保存请求在飞。 */
  saving?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [candidates, setCandidates] = useState<KnowledgeNavNode[]>([])
  const [uploading, setUploading] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // R55：字段级「失焦提交、没变不发请求」——与知识点标题、可视化标题同一套机制。
  // 解析用 Number：输入框里的中间态（空串、""）经 Number 成 NaN，NaN !== 现值必然成立，
  // 会误发一次 patch；所以先判空再回退现值（后端也有 clampDifficulty 兜底）。
  const difficultyField = useCommitOnBlur({
    value: knowledge.difficulty,
    parse: (raw) => (raw.trim() === '' ? knowledge.difficulty : Number(raw)),
    onCommit: (difficulty) => {
      if (Number.isFinite(difficulty)) onPatch({ difficulty })
    },
  })
  const weightField = useCommitOnBlur({
    value: knowledge.weight,
    parse: (raw) => (raw.trim() === '' ? knowledge.weight : Number(raw)),
    onCommit: (weight) => {
      if (Number.isFinite(weight)) onPatch({ weight })
    },
  })
  // 参考文献与前面几个字段同一条规矩：失焦提交、没变不发请求。
  // 不同的只有「相等」的口径——数组要比内容（`Object.is` 永远是假），
  // 所以显式给 `equals`；解析走 `normalizeReferences`，与后端同一份归一。
  // 显式给出元素类型：这个 hook 的泛型默认是 <input>，挂在 <Textarea> 上必须写清。
  const referencesField = useCommitOnBlur<string[], HTMLTextAreaElement>({
    value: knowledge.references ?? [],
    parse: (raw) => normalizeReferences(raw),
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    onCommit: (references) => onPatch({ references }),
  })

  /** 父节点候选：拉导航版全树（只要 id/标题，不需要正文）；失败静默（仍可不选父节点）。仅在展开时拉，省一次请求。 */
  useEffect(() => {
    if (!open) return
    void api
      .treeNav()
      .then(setCandidates)
      .catch(() => setCandidates([]))
  }, [open])

  /**
   * 展平树为「缩进 + 标题」候选，并**排除自身及全部后代**——
   * 挂到自己的子孙下会成环。后端虽有 guard，前端不给选项更安全也更易懂。
   */
  const parentOptions = useMemo(() => {
    const excluded = new Set<string>([knowledge.knowledge_id])
    const mark = (n: KnowledgeNavNode): void => {
      for (const c of n.children) {
        excluded.add(c.knowledge.knowledge_id)
        mark(c)
      }
    }
    const out: Array<{ id: string; label: string }> = []
    const walk = (list: KnowledgeNavNode[], depth: number): void => {
      for (const n of list) {
        if (!excluded.has(n.knowledge.knowledge_id)) {
          out.push({ id: n.knowledge.knowledge_id, label: `${'　'.repeat(depth)}${n.knowledge.title}` })
        }
        walk(n.children, depth + 1)
      }
    }
    walk(candidates, 0)
    return out
  }, [candidates, knowledge.knowledge_id])

  const toggleTag = (id: string) => {
    const next = knowledge.tag_ids.includes(id)
      ? knowledge.tag_ids.filter((x) => x !== id)
      : [...knowledge.tag_ids, id]
    onPatch({ tag_ids: next })
  }

  const pickImage = async (file: File) => {
    setUploading(true)
    setErr(null)
    try {
      const { url } = await uploadImage(file)
      onInsertImage?.(url, file.name.replace(/\.[^.]+$/, ''))
    } catch (e) {
      setErr('图片上传失败：' + (e as Error).message)
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="rounded-md border border-[var(--border)] bg-[var(--panel)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-[var(--fg-muted)] transition-colors hover:text-[var(--fg)]"
      >
        <ChevronRight
          className={cn('h-3.5 w-3.5 shrink-0 transition-transform', open && 'rotate-90')}
        />
        <span>属性与设置</span>
        <span className="ml-auto flex items-center gap-2">
          {knowledge.tag_ids.length > 0 && <span>{knowledge.tag_ids.length} 个标签</span>}
          <span title={DIFFICULTY_HINT}>
            难度 {knowledge.difficulty}·{difficultyLabel(knowledge.difficulty)}
          </span>
          {saving && <Loader2 className="h-3 w-3 animate-spin" />}
        </span>
      </button>

      {open && (
        <div className="flex flex-col gap-3 border-t border-[var(--border)] px-2.5 py-3">
          <div className="flex flex-wrap gap-4">
            <div>
              <label className={LABEL}>父节点</label>
              <select
                className="h-8 max-w-56 rounded-md border border-input bg-background px-2 text-sm"
                value={knowledge.parent_id ?? ''}
                onChange={(e) => onPatch({ parent_id: e.target.value === '' ? null : e.target.value })}
              >
                <option value="">（无父节点）</option>
                {parentOptions.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={LABEL}>类型</label>
              <div className="flex h-8 items-center rounded-md border border-input bg-muted/40 px-2 text-sm text-muted-foreground">
                {knowledge.knowledge_type}
              </div>
            </div>
            <div>
              <label className={LABEL} title={DIFFICULTY_HINT}>
                难度（0-1，越大越简单）
              </label>
              <Input
                type="number"
                min={0}
                max={1}
                step={0.05}
                className="h-8 w-20"
                title={DIFFICULTY_HINT}
                defaultValue={knowledge.difficulty}
                {...difficultyField}
              />
            </div>
            <div>
              <label className={LABEL}>权重</label>
              <Input
                type="number"
                step={0.1}
                min={0}
                className="h-8 w-20"
                defaultValue={knowledge.weight}
                {...weightField}
              />
            </div>
            {onInsertImage && (
              <div>
                <label className={LABEL}>&nbsp;</label>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => {
                    const inp = document.createElement('input')
                    inp.type = 'file'
                    inp.accept = 'image/*'
                    inp.onchange = () => {
                      const f = inp.files?.[0]
                      if (f) void pickImage(f)
                    }
                    inp.click()
                  }}
                  className="flex h-8 items-center gap-1 rounded-md border border-input px-2.5 text-sm transition-colors hover:bg-[var(--hover)] disabled:opacity-50"
                >
                  {uploading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ImagePlus className="h-3.5 w-3.5" />
                  )}
                  {uploading ? '上传中…' : '插入图片'}
                </button>
              </div>
            )}
          </div>

          <div>
            <label className={LABEL}>标签</label>
            {allTags.length === 0 ? (
              <div className="mt-1 text-xs text-muted-foreground">暂无标签，可先在「标签」视图中创建</div>
            ) : (
              <div className="mt-1 flex flex-wrap gap-1.5">
                {allTags.map((tg) => {
                  const on = knowledge.tag_ids.includes(tg.tag_id)
                  return (
                    <button
                      key={tg.tag_id}
                      type="button"
                      onClick={() => toggleTag(tg.tag_id)}
                      className={cn(
                        'rounded-full border border-input px-2 py-0.5 text-xs transition-colors',
                        on ? 'border-primary bg-primary/10 text-[var(--fg)]' : 'text-muted-foreground',
                      )}
                    >
                      #{tg.name}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {err && <div className="text-sm text-destructive">{err}</div>}

          {/* R24 参考文献：正文之后的「出处」清单。
              一行一条、失焦保存（与本面板其它控件一致，没有保存按钮）。
              归一交给 shared 的 normalizeReferences，与后端同一份实现；
              「有没有变」的比较也收进 useCommitOnBlur 的 equals。 */}
          <div>
            <label className={LABEL}>参考文献（一行一条，附在正文最后）</label>
            <Textarea
              data-meta-references
              rows={3}
              className="mt-1 text-sm"
              placeholder={'《高等数学》同济七版 §3.2 P112\n[维基百科·中值定理](https://…)'}
              defaultValue={(knowledge.references ?? []).join('\n')}
              {...referencesField}
            />
          </div>
        </div>
      )}
    </div>
  )
}
