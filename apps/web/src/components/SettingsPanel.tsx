// 设置页：外观（主题 / 语言）、embedding 后端选择、召回通道开关、判定层开关。
//
// 设计取向：默认值必须能开箱可用（在线 API + 全通道开启 + 判定开启），
// 但每一项都可单独关闭 —— 尤其「本地 embedding」，是给不想依赖外部 API 的场景用的。
//
// R19：主题与语言从侧栏头部**收进这里** —— 它们是「设置一次就不动」的偏好，
// 不该占据每屏都在的工具栏位置（侧栏头部只留折叠按钮）。

import { useCallback, useEffect, useState } from 'react'
import {
  api,
  type PublicSettings,
  type EmbedBackend,
  type RecallChannelName,
  type ChatProbeResult,
  type PublicChatProfile,
} from '../api.js'
import { Button } from './ui/button.js'
import { OfflineSettings } from './OfflineSettings.js'
import { cn } from '../lib/utils.js'
import type { Theme } from '../theme.js'
import type { Lang } from '../i18n.js'

export interface SettingsPanelProps {
  theme: Theme
  setTheme: (t: Theme) => void
  lang: Lang
  setLang: (l: Lang) => void
}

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

/** 侧边对话模型可选服务商（均为 OpenAI 兼容接口，与 core 的 LLMConfig 对齐）。 */
const CHAT_PROVIDERS: Array<{ id: string; label: string }> = [
  { id: 'nvidia', label: 'nvidia' },
  { id: 'openai', label: 'openai' },
  { id: 'dashscope', label: 'dashscope（通义）' },
  { id: 'deepseek', label: 'deepseek' },
  { id: 'anthropic', label: 'anthropic' },
  { id: 'mock', label: 'mock（占位）' },
]

export function SettingsPanel({ theme, setTheme, lang, setLang }: SettingsPanelProps) {
  const [s, setS] = useState<PublicSettings | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [apiKey, setApiKey] = useState('')
  // R62：逐档的密钥草稿（id → 值）。每个档位一个输入框，不能共用一个 state。
  const [chatKeys, setChatKeys] = useState<Record<string, string>>({})
  /** 逐档的探测结果 + 正在探测的档位 id */
  const [chatProbe, setChatProbe] = useState<Record<string, ChatProbeResult>>({})
  const [probing, setProbing] = useState<string | null>(null)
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

  const patch = async (
    p: Parameters<typeof api.updateSettings>[0],
    note?: string,
  ): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await api.updateSettings(p)
      setS(r.settings)
      setMsg(note ?? `已应用 —— 当前后端：${r.backend}`)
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

  // 侧边对话模型（R62）：多档列表，全量提交。
  // 逐档的密钥输入框状态：id → 草稿值。存成 map 而不是单值，
  // 否则同时编辑两档时后改的会覆盖前一个的输入。
  const saveChat = (): void => {
    if (!s) return
    const profiles = s.chat.profiles
    void submitChat(profiles, s.chat.activeId, '对话模型已保存').then(() => setChatKeys({}))
  }

  /**
   * 启用某档：只提交 activeId，**不**走 `patch`。
   *
   * 关键：`patch` 会用服务端返回覆盖整个 `s`。切换启用是个高频动作，
   * 用户很可能正在别的卡片里改着 model 名还没保存——如果走 patch，
   * 那次 setS 会把所有未保存的编辑抹掉（切一下启用，刚打的字全没了）。
   * 所以这里只改本地 activeId 并单独发请求，其余字段一概不碰。
   */
  const activateChat = (id: string): void => {
    if (!s) return
    // 本地先改，避免请求回来前单选框闪回旧值
    setS({ ...s, chat: { ...s.chat, activeId: id } })
    setBusy(true)
    setMsg(null)
    void (async () => {
      try {
        await api.updateSettings({ chat: { activeId: id } })
        setMsg('已切换对话模型')
      } catch (e) {
        setErr((e as Error).message)
      } finally {
        setBusy(false)
      }
    })()
  }

  const addChatProfile = (): void => {
    if (!s) return
    const used = new Set(s.chat.profiles.map((p) => p.id))
    let n = s.chat.profiles.length + 1
    while (used.has(`p${n}`)) n++
    const id = `p${n}`
    const next = {
      id,
      name: '',
      provider: s.chat.profiles[0]?.provider ?? 'nvidia',
      model: '',
      baseUrl: '',
      hasApiKey: false,
      apiKeyFromEnv: false,
    }
    setS({ ...s, chat: { profiles: [...s.chat.profiles, next], activeId: s.chat.activeId } })
  }

  /**
   * 删除某档。与 `activateChat` 同理不走 `patch`：
   * 删一张卡不该把别的卡里还没保存的改动一起丢掉。
   * 提交的是**当前本地列表**（含未保存编辑），所以顺带把它们也存了，符合直觉。
   */
  const removeChatProfile = (id: string): void => {
    if (!s) return
    const profiles = s.chat.profiles.filter((p) => p.id !== id)
    // 删掉的正是启用档时，启用权交给剩下的第一个，避免「启用了一个不存在的档」
    const activeId = s.chat.activeId === id ? (profiles[0]?.id ?? '') : s.chat.activeId
    const nextKeys = { ...chatKeys }
    delete nextKeys[id]
    setS({ ...s, chat: { profiles, activeId } })
    setChatKeys(nextKeys)
    void submitChat(profiles, activeId, '已删除该档位')
  }

  /**
   * 提交档位列表但**不用响应覆盖本地 state**（保留未保存编辑与刚输入的 key）。
   * 与 `patch` 的区别就在这里：patch 的 `setS(r.settings)` 适合「服务端是唯一真源」
   * 的字段（如 embedding 后端），而对话档位有大量本地草稿，被覆盖就是丢用户输入。
   */
  const submitChat = async (
    profiles: PublicChatProfile[],
    activeId: string,
    note: string,
  ): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      await api.updateSettings({
        chat: {
          profiles: profiles.map((p) => {
            const draft = chatKeys[p.id]
            return {
              id: p.id,
              name: p.name,
              provider: p.provider,
              model: p.model,
              baseUrl: p.baseUrl,
              ...(draft ? { apiKey: draft } : {}),
            }
          }),
          activeId,
        },
      })
      setMsg(note)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  /** 探测某档连通性。未保存的草稿也能测（传完整字段），否则得先存一个可能 404 的配置。 */
  const probeChat = async (id: string): Promise<void> => {
    if (!s) return
    const p = s.chat.profiles.find((x) => x.id === id)
    if (!p) return
    setProbing(id)
    try {
      const draft = chatKeys[id]
      const r = await api.testChat({
        id,
        provider: p.provider,
        model: p.model,
        baseUrl: p.baseUrl,
        ...(draft ? { apiKey: draft } : {}),
      })
      setChatProbe((cur) => ({ ...cur, [id]: r }))
    } catch (e) {
      setChatProbe((cur) => ({
        ...cur,
        [id]: { ok: false, ms: 0, model: p.model, error: (e as Error).message },
      }))
    } finally {
      setProbing(null)
    }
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

  // R19：外观偏好（纯本机设置，不依赖后端）—— 放在早返回之前，
  // 这样即使后端设置加载失败，用户仍能改主题 / 语言。
  const appearance = (
    <section className="space-y-3" data-settings-appearance>
      <div>
        <h3 className="text-sm font-medium">外观</h3>
        <p className="text-xs text-muted-foreground">
          主题与界面语言，存在本机浏览器，不影响知识数据。
        </p>
      </div>
      <div className="flex flex-wrap gap-8">
        <div className="text-xs">
          <div className="mb-1.5 text-muted-foreground">主题</div>
          <div className="flex gap-2">
            {(['light', 'dark'] as Theme[]).map((th) => (
              <button
                key={th}
                type="button"
                data-theme-option={th}
                onClick={() => setTheme(th)}
                className={cn(
                  'rounded-md border px-3 py-1.5 text-sm transition-colors',
                  theme === th ? 'border-ring bg-accent' : 'border-border hover:bg-accent/50',
                )}
              >
                {th === 'light' ? '☀ 浅色' : '🌙 暗黑'}
              </button>
            ))}
          </div>
        </div>
        <div className="text-xs">
          <div className="mb-1.5 text-muted-foreground">界面语言</div>
          <div className="flex gap-2">
            {(
              [
                ['zh', '中文'],
                ['en', 'English'],
              ] as Array<[Lang, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-lang-option={id}
                onClick={() => setLang(id)}
                className={cn(
                  'rounded-md border px-3 py-1.5 text-sm transition-colors',
                  lang === id ? 'border-ring bg-accent' : 'border-border hover:bg-accent/50',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  )

  if (!s) {
    return (
      <div className="space-y-8 p-6">
        <h2 className="text-base font-medium">设置</h2>
        {appearance}
        <div className="text-sm text-muted-foreground">{err ?? '加载设置中…'}</div>
      </div>
    )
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

      {appearance}

      <section className="space-y-3" data-settings-chat>
        <div>
          <h3 className="text-sm font-medium">侧边对话模型</h3>
          <p className="text-xs text-muted-foreground">
            右侧「知识助手」用的模型，需要支持视觉（可直接发图）。可以配多档，勾选其中一个启用；
            baseUrl 留空用服务商默认地址，API Key 留空回退到该服务商的 .env。改完下一轮对话即生效。
          </p>
        </div>

        {s.chat.profiles.length === 0 && (
          <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
            还没有配置档位。点下面「+ 新增档位」开始，或先在 .env 里设好 LLM_VISION_* 。
          </div>
        )}

        {s.chat.profiles.map((p, i) => {
          const active = p.id === s.chat.activeId
          const r = chatProbe[p.id]
          return (
            <div
              key={p.id}
              data-chat-profile={p.id}
              data-chat-active={active ? '1' : '0'}
              className={cn(
                'space-y-2 rounded-lg border p-3',
                active ? 'border-ring bg-accent/40' : 'border-border',
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-sm">
                  <input
                    type="radio"
                    name="chat-active"
                    data-chat-radio={p.id}
                    checked={active}
                    disabled={busy}
                    onChange={() => activateChat(p.id)}
                  />
                  <span className={active ? 'font-medium' : ''}>
                    {active ? '启用中' : '启用'}
                  </span>
                </label>
                <input
                  className="min-w-40 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm"
                  placeholder={`档位名（如 快问快答 / 能看图）`}
                  data-chat-name={p.id}
                  value={p.name}
                  onChange={(ev) => {
                    const profiles = [...s.chat.profiles]
                    profiles[i] = { ...p, name: ev.target.value }
                    setS({ ...s, chat: { ...s.chat, profiles } })
                  }}
                />
                <Button
                  size="sm"
                  variant="outline"
                  data-chat-probe={p.id}
                  disabled={busy || probing === p.id}
                  onClick={() => void probeChat(p.id)}
                >
                  {probing === p.id ? '测试中…' : '测试'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-chat-remove={p.id}
                  disabled={busy}
                  onClick={() => removeChatProfile(p.id)}
                >
                  删除
                </Button>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <label className="text-xs">
                  <div className="mb-1 text-muted-foreground">服务商</div>
                  <select
                    className="rounded-md border border-border bg-background px-2 py-1 text-sm"
                    data-chat-provider={p.id}
                    value={p.provider}
                    onChange={(ev) => {
                      const profiles = [...s.chat.profiles]
                      profiles[i] = { ...p, provider: ev.target.value }
                      setS({ ...s, chat: { ...s.chat, profiles } })
                    }}
                  >
                    <option value="">（未指定）</option>
                    {CHAT_PROVIDERS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex-1 text-xs">
                  <div className="mb-1 text-muted-foreground">模型</div>
                  <input
                    className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                    placeholder="如 nvidia/nemotron-3.5-bolt-e4b"
                    data-chat-model={p.id}
                    value={p.model}
                    onChange={(ev) => {
                      const profiles = [...s.chat.profiles]
                      profiles[i] = { ...p, model: ev.target.value }
                      setS({ ...s, chat: { ...s.chat, profiles } })
                    }}
                  />
                </label>
              </div>

              <label className="block text-xs">
                <div className="mb-1 text-muted-foreground">
                  Base URL
                  <span className="ml-2 text-muted-foreground/70">留空 = 服务商默认地址</span>
                </div>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                  placeholder="如 https://integrate.api.nvidia.com/v1"
                  data-chat-baseurl={p.id}
                  value={p.baseUrl}
                  onChange={(ev) => {
                    const profiles = [...s.chat.profiles]
                    profiles[i] = { ...p, baseUrl: ev.target.value }
                    setS({ ...s, chat: { ...s.chat, profiles } })
                  }}
                />
              </label>

              <label className="block text-xs">
                <div className="mb-1 text-muted-foreground">
                  API Key
                  {p.hasApiKey && (
                    <span className="ml-2 text-foreground">
                      已配置{p.apiKeyFromEnv ? '（来自 .env）' : ''}
                    </span>
                  )}
                </div>
                <input
                  type="password"
                  className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                  placeholder={p.hasApiKey ? '留空则不修改' : '粘贴 API key'}
                  data-chat-key={p.id}
                  value={chatKeys[p.id] ?? ''}
                  onChange={(ev) => setChatKeys({ ...chatKeys, [p.id]: ev.target.value })}
                />
              </label>

              {/* 探测结果就地展示：换模型是「试出来」的，报错必须贴着那一档看 */}
              {r && (
                <div
                  data-chat-probe-result={p.id}
                  className={cn(
                    'rounded-md px-2 py-1.5 text-xs',
                    r.ok ? 'bg-secondary' : 'bg-destructive/10 text-destructive',
                  )}
                >
                  {r.ok ? (
                    <>
                      ✅ {r.model} · {(r.ms / 1000).toFixed(1)}s · 返回「{r.content}」
                      {r.reasoning_chars ? ` · reasoning ${r.reasoning_chars} 字` : ''}
                    </>
                  ) : (
                    <>
                      ❌ {r.model || '（未填模型）'}
                      {r.status ? ` · HTTP ${r.status}` : ''} · {r.hint || r.error || r.code}
                    </>
                  )}
                </div>
              )}
            </div>
          )
        })}

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" data-chat-add onClick={addChatProfile} disabled={busy}>
            + 新增档位
          </Button>
          <Button size="sm" data-chat-save onClick={saveChat} disabled={busy || s.chat.profiles.length === 0}>
            保存
          </Button>
        </div>
      </section>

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

      <OfflineSettings />
    </div>
  )
}
