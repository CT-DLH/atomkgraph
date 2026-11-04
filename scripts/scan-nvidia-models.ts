// NVIDIA 目录全量可用性扫描（R61）
//
// 与 bench-nvidia-models.ts 的分工：
//   这个脚本回答「85 个模型里哪些还活着」，用**最小请求**（32 tokens）快速过一遍；
//   bench 那个回答「活着的那几个有多快/能不能干重活」，用真 prompt。
//
// 「在目录里」≠「能用」是这一轮反复踩到的坑：2026-10-27 时 bolt 还在目录里但
// 调用直接 404「Not found for account」——目录是账号无关的商品目录，可用性是账号级的。
// 所以必须真发请求，只看 /v1/models 会给出错误的乐观结论。
//
// 用法：
//   npx tsx scripts/scan-nvidia-models.ts              # 扫全部（约 85×2s，并发 6）
//   npx tsx scripts/scan-nvidia-models.ts --conc 10
//   npx tsx scripts/scan-nvidia-models.ts --only chat  # chat | embed | all

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

process.loadEnvFile(join(process.cwd(), '.env'))
const API_KEY = process.env.NVIDIA_API_KEY ?? ''
const BASE = 'https://integrate.api.nvidia.com/v1'
if (!API_KEY) {
  console.error('NVIDIA_API_KEY 未配置')
  process.exit(1)
}

const argv = process.argv.slice(2)
const argOf = (n: string): string | undefined => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const CONC = Math.max(1, Number(argOf('conc') ?? 6))
const ONLY = argOf('only') ?? 'all'
const TIMEOUT = Number(argOf('timeout') ?? 45_000)

/** 这个 id 看起来是什么用途——决定用哪种探针，别拿视觉模型测 JSON。 */
type Kind = 'chat' | 'embed' | 'other'
function kindOf(id: string): Kind {
  if (/embed|rerank/i.test(id)) return 'embed'
  // 这些是专用模型（安全/解析/检索/视频检测），发通用 chat 请求必然是「使用错误」而非「不可用」
  if (/guard|safety|parse|reward|detector|deplot|kosmos|nvclip|gliner|translate|asr|tts/i.test(id)) return 'other'
  return 'chat'
}

interface ProbeRow {
  id: string
  kind: Kind
  ok: boolean
  ms: number
  status?: number
  dim?: number
  content?: string
  reasoningChars?: number
  finish?: string | null
  err?: string
  /**
   * HTTP 200 但 `content` 为空。
   *
   * 这一档必须与「404 不可用」分开：它说明模型**活着**，只是 32 tokens 的预算
   * 被思维链（`reasoning_content`）吃光了。2026-11-04 实测 `z-ai/glm-5.3-flash`
   * 就走这一档——它是有视觉能力的那个模型，把「空正文」误报成「模型不可用」
   * 会直接把 .env 里唯一能看图的模型判死刑。
   */
  emptyContent?: boolean
}

async function probeChat(id: string): Promise<ProbeRow> {
  const t0 = Date.now()
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: id,
        messages: [{ role: 'user', content: '只回两个字：收到' }],
        max_tokens: 32,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(TIMEOUT),
    })
    const ms = Date.now() - t0
    const text = await r.text()
    if (!r.ok) {
      return { id, kind: 'chat', ok: false, ms, status: r.status, err: text.slice(0, 130) }
    }
    const j = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string | null; reasoning_content?: string }; finish_reason?: string }>
      usage?: unknown
    }
    const ch = j.choices?.[0]
    const content = String(ch?.message?.content ?? '')
    const reasoning = String(ch?.message?.reasoning_content ?? '')
    const empty = !content.trim()
    return {
      id,
      kind: 'chat',
      ok: !empty,
      ms,
      content: content.slice(0, 40),
      reasoningChars: reasoning.length,
      finish: ch?.finish_reason ?? null,
      // 400/404 才算「不可用」；200 + 空正文是「可用但这次没答出来」
      ...(empty ? { emptyContent: true, err: reasoning.length ? `空正文（reasoning ${reasoning.length} 字吃光 32 tokens）` : `空正文（finish=${ch?.finish_reason}）` } : {}),
    }
  } catch (e) {
    return { id, kind: 'chat', ok: false, ms: Date.now() - t0, err: String((e as Error).message ?? e) }
  }
}

async function probeEmbed(id: string): Promise<ProbeRow> {
  const t0 = Date.now()
  try {
    const r = await fetch(`${BASE}/embeddings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: id, input: ['探测向量维度'], input_type: 'passage' }),
      signal: AbortSignal.timeout(TIMEOUT),
    })
    const ms = Date.now() - t0
    const text = await r.text()
    if (!r.ok) return { id, kind: 'embed', ok: false, ms, status: r.status, err: text.slice(0, 130) }
    const j = JSON.parse(text) as { data?: Array<{ embedding?: number[] }> }
    const dim = j.data?.[0]?.embedding?.length ?? 0
    return { id, kind: 'embed', ok: dim > 0, ms, dim }
  } catch (e) {
    return { id, kind: 'embed', ok: false, ms: Date.now() - t0, err: String((e as Error).message ?? e) }
  }
}

async function main(): Promise<void> {
  const t0 = Date.now()
  const r = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${API_KEY}` } })
  if (!r.ok) {
    console.error(`列目录失败：HTTP ${r.status} ${await r.text()}`)
    process.exit(1)
  }
  const j = (await r.json()) as { data: Array<{ id: string }> }
  let ids = j.data.map((m) => m.id).sort()
  console.log(`目录 ${ids.length} 个模型，并发 ${CONC}，超时 ${TIMEOUT / 1000}s`)

  if (ONLY !== 'all') ids = ids.filter((id) => kindOf(id) === ONLY)
  console.log(`本次探测 ${ids.length} 个（only=${ONLY}）\n`)

  const rows: ProbeRow[] = []
  let cursor = 0
  const total = ids.length
  let done = 0

  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++
      if (i >= ids.length) return
      const id = ids[i]!
      const kind = kindOf(id)
      const row = kind === 'embed' ? await probeEmbed(id) : await probeChat(id)
      rows.push(row)
      done++
      const pct = ((done / total) * 100).toFixed(0).padStart(3)
      console.log(
        `${row.ok ? '✅' : '❌'} [${pct}%] ${id.padEnd(48)} ${(row.ms / 1000).toFixed(1).padStart(6)}s ` +
          (row.ok
            ? row.kind === 'embed'
              ? `${row.dim} 维`
              : `"${row.content}" reasoning=${row.reasoningChars}`
            : `HTTP ${row.status ?? '-'} ${row.err ?? ''}`),
      )
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, ids.length) }, () => worker()))

  rows.sort((a, b) => Number(b.ok) - Number(a.ok) || a.ms - b.ms)
  const okChat = rows.filter((x) => x.ok && x.kind === 'chat')
  const okEmbed = rows.filter((x) => x.ok && x.kind === 'embed')
  const emptyChat = rows.filter((x) => x.emptyContent)
  const dead = rows.filter((x) => !x.ok && !x.emptyContent)

  const lines: string[] = []
  lines.push(`# NVIDIA 目录可用性扫描（${new Date().toISOString()}）`)
  lines.push('')
  lines.push(`目录 ${total} 个 · 实测 ${rows.length} 个 · 并发 ${CONC} · 总耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`)
  lines.push('')
  lines.push('## 三种状态，别混为一谈')
  lines.push('')
  lines.push('| 状态 | 数量 | 含义 |')
  lines.push('|------|------|------|')
  lines.push(`| ✅ 可用 | 对话 ${okChat.length} / 向量 ${okEmbed.length} | 真回了正文（或非零维向量） |`)
  lines.push(`| ⚠️ 空正文 | ${emptyChat.length} | 模型**活着**，但 32 tokens 预算被思维链吃光——推理模型的特征，不是不可用 |`)
  lines.push(`| ❌ 不可用 | ${dead.length} | 404「Not found for account」/ 400 使用错误 / 超时 |`)
  lines.push('')
  lines.push('> 「在目录里」≠「能用」：目录是账号无关的商品目录，可用性是账号级的。')
  lines.push('> 而「HTTP 200 + 空 content」≠「不可用」：那是推理模型把预算花在 `reasoning_content` 上。')
  lines.push('')
  lines.push('| 模型 | 类型 | 状态 | 首次延迟 | 说明 |')
  lines.push('|------|------|------|----------|------|')
  for (const row of rows) {
    const state = row.ok ? '✅' : row.emptyContent ? '⚠️' : '❌'
    lines.push(
      `| ${row.id} | ${row.kind} | ${state} | ${(row.ms / 1000).toFixed(1)}s | ` +
        `${
          row.ok
            ? row.kind === 'embed'
              ? `${row.dim} 维`
              : `${row.reasoningChars ? `推理模型（reasoning ${row.reasoningChars} 字）` : '非推理'}`
            : (row.err ?? '无响应').slice(0, 90).replace(/\|/g, '/')
        } |`,
    )
  }

  const out = lines.join('\n')
  writeFileSync(join(process.cwd(), '.cache', 'nvidia-scan.md'), out, 'utf8')
  writeFileSync(
    join(process.cwd(), '.cache', 'nvidia-scan.json'),
    JSON.stringify({ at: new Date().toISOString(), rows }, null, 2),
    'utf8',
  )
  console.log(
    `\n可用：对话 ${okChat.length} / 向量 ${okEmbed.length} · 空正文（推理模型吃光预算）${emptyChat.length} · 不可用 ${dead.length}`,
  )
  console.log(`   可用对话：${okChat.map((x) => x.id).join(', ') || '（无）'}`)
  console.log(`   空正文  ：${emptyChat.map((x) => x.id).join(', ') || '（无）'}`)
  console.log('→ .cache/nvidia-scan.md / .cache/nvidia-scan.json')
}

await main()