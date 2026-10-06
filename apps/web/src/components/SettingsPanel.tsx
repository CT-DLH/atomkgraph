// 设置页：embedding 后端选择、召回通道开关、判定层开关。
//
// 设计取向：默认值必须能开箱可用（在线 API + 全通道开启 + 判定开启），
// 但每一项都可单独关闭 —— 尤其「本地 embedding」，是给不想依赖外部 API 的场景用的。

import { useCallback, useEffect, useState } from 'react'
import {
  api,
  type PublicSettings,
  type EmbedBackend,
  type RecallChannelName,
} from '../api.js'
import { Button } from './ui/button.js'

const BACKENDS: Array<{ id: EmbedBackend; label: string; hint: string }> = [
  { id: 'online', label: '在线 API', hint: 'dashscope / openai / nvidia，需要 API key' },
  { id: 'local-builtin', label: '内置模型', hint: '进程内推理，首次下载约 24MB，之后完全离线' },
  { id: 'local-http', label: '本地服务', hint: 'Ollama / LM Studio 等，填地址即可，零依赖' },
  { id: 'off', label: '关闭', hint: '不调用任何向量服务，检索降级为词法 + 标题 + 标签' },
]

const CHANNELS: Array<{ id: RecallChannelName; label: string; hint: string }> = [
  { id: 'hash', label: '内容指纹', hint: '内容完全一致，零成本拦真重复' },
  { id: 'title', label: '标题匹配', hint: '归一化后比对，抓同义与包含关系' },
  { id: 'lexical', label: '词法检索', hint: '中文 bigram + IDF 加权，本地零依赖' },
  { id: 'vector', label: '向量语义', hint: '依赖上方 embedding 后端' },
  { id: 'tag', label: '标签路径', hint: '同标签 / 共享祖先，R10 里确认的最强信号' },
]

const ACTIONS: Record<string, string> = {
  new: '新建',
  merge: '合并（重复）',
  supplement: '补充到已有节点',
  relate: '新建并建立关联',
}

export function SettingsPanel() {
  const [s, setS] = useState<PublicSettings | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [probe, setProbe] = useState<{
    backend: string
    ok: boolean
    dim?: number
    ms?: number
    error?: string
  } | null>(null)

  const load = useCallback(async () => {
    try {
      setS(await api.settings())
      setErr(null)
    } catch (e) {
      setErr((e as Error).message)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const patch = async (p: Parameters<typeof api.updateSettings>[0]): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await api.updateSettings(p)
      setS(r.settings)
      setMsg(`已应用 —— 当前后端：${r.backend}`)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const setBackend = (b: EmbedBackend): void => {
    void patch({ embedding: { backend: b } })
  }

  const saveOnline = (): void => {
    if (!s) return
    const body: Record<string, unknown> = {
      provider: s.embedding.provider,
      model: s.embedding.model,
    }
    if (apiKey) body.apiKey = apiKey
    void patch({ embedding: body as never }).then(() => setApiKey(''))
  }

  const runProbe = async (): Promise<void> => {
    setBusy(true)
    setProbe(null)
    try {
      setProbe(await api.testEmbedding())
    } catch (e) {
      setProbe({ backend: '—', ok: false, error: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const runReindex = async (): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await api.reindex()
      setMsg(`索引重建完成：${r.indexed} 个块`)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!s) {
    return <div className="p-6 text-sm text-muted-foreground">{err ?? '加载设置中…'}</div>
  }

  const e = s.embedding

  return (
    <div className="space-y-8 p-6">
      <div>
        <h2 className="text-base font-medium">设置</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          检索拆成两层：<b>召回</b>（多路融合挑候选，不做判断）与<b>判定</b>（LLM 决定新增还是补充）。
          下面分别配置。
        </p>
      </div>

      {err && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</div>}
      {msg && <div className="rounded-md bg-secondary px-3 py-2 text-sm">{msg}</div>}

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-medium">Embedding 后端</h3>
          <p className="text-xs text-muted-foreground">
            只影响「召回层」的向量通道。关闭后其余通道照常工作。
          </p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {BACKENDS.map((b) => (
            <button
              key={b.id}
              onClick={() => setBackend(b.id)}
              disabled={busy}
              className={
                'rounded-lg border p-3 text-left transition-colors disabled:opacity-50 ' +
                (e.backend === b.id
                  ? 'border-ring bg-accent'
                  : 'border-border hover:bg-accent/50')
              }
            >
              <div className="text-sm font-medium">{b.label}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">{b.hint}</div>
            </button>
          ))}
        </div>

        {e.backend === 'online' && (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-end gap-2">
              <label className="text-xs">
                <div className="mb-1 text-muted-foreground">服务商</div>
                <select
                  className="rounded-md border border-border bg-background px-2 py-1 text-sm"
                  value={e.provider}
                  onChange={(ev) =>
                    void patch({ embedding: { provider: ev.target.value as never } })
                  }
                >
                  <option value="dashscope">dashscope（通义）</option>
                  <option value="openai">openai</option>
                  <option value="nvidia">nvidia</option>
                </select>
              </label>
              <label className="flex-1 text-xs">
                <div className="mb-1 text-muted-foreground">模型</div>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                  value={e.model}
                  onChange={(ev) => setS({ ...s, embedding: { ...e, model: ev.target.value } })}
                />
              </label>
            </div>
            <label className="block text-xs">
              <div className="mb-1 text-muted-foreground">
                API Key
                {e.hasApiKey && (
                  <span className="ml-2 text-foreground">
                    已配置{e.apiKeyFromEnv ? '（来自 .env）' : ''}
                  </span>
                )}
              </div>
              <input
                type="password"
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                placeholder={e.hasApiKey ? '留空则不修改' : '粘贴 API key'}
                value={apiKey}
                onChange={(ev) => setApiKey(ev.target.value)}
              />
            </label>
            <Button size="sm" variant="outline" onClick={saveOnline} disabled={busy}>
              保存
            </Button>
          </div>
        )}

        {e.backend === 'local-builtin' && (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <label className="block text-xs">
              <div className="mb-1 text-muted-foreground">模型</div>
              <input
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                value={e.builtinModel}
                onChange={(ev) => setS({ ...s, embedding: { ...e, builtinModel: ev.target.value } })}
              />
            </label>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void patch({ embedding: { builtinModel: e.builtinModel } })}
              disabled={busy}
            >
              保存
            </Button>
            <p className="text-xs text-muted-foreground">
              首次加载会从 HuggingFace 拉取量化模型并缓存，之后离线可用。默认{' '}
              <code>bge-small-zh-v1.5</code>（512 维，约 24MB）。
            </p>
          </div>
        )}

        {e.backend === 'local-http' && (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex-1 text-xs">
                <div className="mb-1 text-muted-foreground">服务地址</div>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                  value={e.localBaseUrl}
                  onChange={(ev) => setS({ ...s, embedding: { ...e, localBaseUrl: ev.target.value } })}
                />
              </label>
              <label className="flex-1 text-xs">
                <div className="mb-1 text-muted-foreground">模型</div>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                  value={e.localModel}
                  onChange={(ev) => setS({ ...s, embedding: { ...e, localModel: ev.target.value } })}
                />
              </label>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void patch({
                  embedding: { localBaseUrl: e.localBaseUrl, localModel: e.localModel },
                })
              }
              disabled={busy}
            >
              保存
            </Button>
            <p className="text-xs text-muted-foreground">
              需实现 OpenAI 兼容的 <code>POST /embeddings</code>。Ollama 例：
              <code>ollama pull bge-m3</code>，地址填 <code>http://127.0.0.1:11434/v1</code>。
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => void runProbe()} disabled={busy}>
            测试连接
          </Button>
          <Button size="sm" variant="outline" onClick={() => void runReindex()} disabled={busy}>
            重建向量索引
          </Button>
          <span className="text-xs text-muted-foreground">
            换后端或模型后索引维度会变，需重建一次
          </span>
        </div>
        {probe && (
          <div
            className={
              'rounded-md px-3 py-2 text-xs ' +
              (probe.ok ? 'bg-secondary' : 'bg-destructive/10 text-destructive')
            }
          >
            {probe.ok
              ? `✓ ${probe.backend} 可用 —— ${probe.dim} 维，${probe.ms} ms`
              : `✗ ${probe.backend}：${probe.error}`}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-medium">召回通道</h3>
          <p className="text-xs text-muted-foreground">
            多路互补召回后按排名融合（RRF），<b>不使用任何相似度阈值</b> —— 实测单通道都有致命误判：
            词法把「线程管理」当成「进程管理」（字面 0.75），向量也会把「线程的调度」排到「进程管理」前面（0.724 &gt; 0.683）。
          </p>
        </div>
        <div className="space-y-1">
          {CHANNELS.map((c) => (
            <label key={c.id} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={s.recall.channels[c.id]}
                onChange={(ev) =>
                  void patch({ recall: { channels: { [c.id]: ev.target.checked } } })
                }
              />
              <span>
                {c.label}
                <span className="ml-2 text-xs text-muted-foreground">{c.hint}</span>
              </span>
            </label>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">候选数量</span>
          <input
            type="number"
            min={1}
            max={50}
            className="w-20 rounded-md border border-border bg-background px-2 py-1 text-sm"
            value={s.recall.limit}
            onChange={(ev) => void patch({ recall: { limit: Number(ev.target.value) } })}
          />
        </label>
      </section>

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-medium">判定层</h3>
          <p className="text-xs text-muted-foreground">
            把召回候选交给 LLM，输出「新建 / 合并 / 补充 / 关联」。关闭后只给候选，由你决定。
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={s.judge.enabled}
            onChange={(ev) => void patch({ judge: { enabled: ev.target.checked } })}
          />
          启用 LLM 判定
        </label>
        <p className="text-xs text-muted-foreground">
          可用动作：{Object.entries(ACTIONS).map(([k, v]) => `${k}=${v}`).join('，')}
        </p>
      </section>
    </div>
  )
}
