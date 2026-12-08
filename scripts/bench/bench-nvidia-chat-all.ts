// NVIDIA 目录「全量对话模型」实测（R61）
//
// 为什么要有这个脚本，而不是继续用 scan-nvidia-models.ts：
//   scan 用的是 32 tokens 的最小请求，它只能回答「端口通不通」。
//   32 tokens 对推理模型是**系统性误判**——实测 glm-5.3-flash / lightning-30b /
//   nano-omni 在 32 tokens 下稳定返回 content=null（预算全被 reasoning_content 吃掉），
//   给到 4096 就正常回「收到」。把这一档当成「模型不可用」，会直接删掉好模型。
//
// 所以这里分两档，都按项目真实参数：
//   档位 1（轻）：max_tokens 1024 / 90s —— 只验「活着且能出正文」，快，全量跑得起
//   档位 2（重）：真抽题 prompt / max_tokens 8192 / 240s —— 验「能不能干录入的活」
//
// 并发刻意用 1：并发测出来的延迟不是模型延迟，是排队延迟。想快可以调 --conc，
// 但报表里的数字就不再是可比的单次延迟了。
//
// 用法：
//   npx tsx scripts/bench-nvidia-chat-all.ts                    # 两档全跑
//   npx tsx scripts/bench-nvidia-chat-all.ts --light-only        # 只跑轻档（快）
//   npx tsx scripts/bench-nvidia-chat-all.ts --retry-failed      # 失败的再试一次，分辨上游抖动
//   npx tsx scripts/bench-nvidia-chat-all.ts --only glm,nemotron

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatDetailed, type LLMConfig } from '../../packages/core/src/llm/client.js'
import { QUESTION_EXTRACT_SYSTEM_PROMPT, buildQuestionExtractUserPrompt } from '../../packages/core/src/llm/question-extract-prompt.js'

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
const has = (n: string): boolean => argv.includes(`--${n}`)
const LIGHT_ONLY = has('light-only')
const RETRY_FAILED = has('retry-failed')
const ONLY = argOf('only')?.split(',').map((s) => s.trim()).filter(Boolean)
const LIGHT_TIMEOUT = Number(argOf('light-timeout') ?? 90_000)
const HEAVY_TIMEOUT = Number(argOf('heavy-timeout') ?? 240_000)

/**
 * 哪些 id 不该当「通用对话模型」测。
 *
 * 判据是**用途**而不是名字好不好听：安全分类器、版面解析、检索重排、语音翻译
 * 这些模型用通用 chat 消息去问，返回的「400 使用错误」说明的是「你问错了」，
 * 不是「模型坏了」。把它们计进成功率会让报表失去意义，所以单列一档。
 */
const NOT_GENERAL_CHAT =
  /embed|rerank|guard|safety|parse|reward|detector|deplot|kosmos|nvclip|gliner|asr|tts|video|cosmos|calibration|translate/i

const PAPER = `一、单项选择题
01.计算机网络可被理解为（）
A.执行计算机数据处理的软件模块
B.由自治的计算机互连起来的集合体
C.多个处理器通过共享内存实现的紧耦合系统
D.用于共同完成一项任务的分布式系统
02.下列不属于计算机网络功能的是（)。
A. 提高系统可靠性B. 提高工作效率
C. 分数据的综合处理D. 使各计算机相对独立
03.下列关于网络中的计算机的描述，正确的是（)。
A。 各自独立，没有联系B. 拥有独立的操作系统
C. 互相千扰D. 拥有共同的操作系统`

interface Res {
  ok: boolean
  ms: number
  status?: number
  contentChars: number
  reasoningChars: number
  finish?: string | null
  /** 判据结论（人话） */
  verdict: string
  /** 失败原始原因 */
  err?: string
}

function classifyErr(e: unknown): { verdict: string; err: string; status?: number } {
  const err = e as { code?: string; message?: string; detail?: { status?: number; raw?: string } }
  const status = err.detail?.status
  const raw = err.detail?.raw ?? ''
  const head = `${err.code ?? ''} ${err.message ?? ''}`.trim()
  if (err.code === 'LLM_TIMEOUT') return { verdict: '超时', err: head }
  if (status === 404) return { verdict: '404 账号无权', err: raw.slice(0, 120), status }
  if (status === 400) return { verdict: '400 请求被拒', err: raw.slice(0, 160), status }
  if (status === 429) return { verdict: '429 限流', err: raw.slice(0, 120), status }
  if (status && status >= 500) return { verdict: `上游 ${status}`, err: raw.slice(0, 120), status }
  return { verdict: '网络/其他', err: head.slice(0, 160), status }
}

/** 档位 1：轻量。只要它回一句正文，就说明「活着且能出 content」。 */
async function light(cfg: LLMConfig): Promise<Res> {
  const t0 = Date.now()
  try {
    const r = await chatDetailed(
      cfg,
      [{ role: 'user', content: '用一句话（不超过 40 字）解释什么是「单点故障」。' }],
      { maxTokens: 1024, temperature: 0, timeoutMs: LIGHT_TIMEOUT },
    )
    const ms = Date.now() - t0
    const chars = r.content.trim().length
    return {
      ok: chars > 0,
      ms,
      contentChars: chars,
      reasoningChars: r.reasoning?.length ?? 0,
      finish: r.finish_reason,
      verdict: chars > 0 ? `${chars} 字` : `空正文（reasoning ${r.reasoning?.length ?? 0} 字 / finish=${r.finish_reason}）`,
    }
  } catch (e) {
    const c = classifyErr(e)
    return {
      ok: false,
      ms: Date.now() - t0,
      contentChars: 0,
      reasoningChars: 0,
      verdict: c.verdict,
      err: c.err,
      ...(c.status ? { status: c.status } : {}),
    }
  }
}

/** 档位 2：真实抽题。判据与录入链路一致——3 道题必须抽出 3 道且 JSON 合法。 */
async function heavy(cfg: LLMConfig): Promise<Res> {
  const t0 = Date.now()
  try {
    const r = await chatDetailed(
      cfg,
      [
        { role: 'system', content: QUESTION_EXTRACT_SYSTEM_PROMPT },
        {
          role: 'user',
          content: buildQuestionExtractUserPrompt(
            PAPER,
            '这是试卷原文第 1 块（全文共 1 块）。一块里通常有多道题，请逐题识别：不要漏题，也不要把相邻两题合成一题。',
          ),
        },
      ],
      { json: true, maxTokens: 8192, temperature: 0, timeoutMs: HEAVY_TIMEOUT },
    )
    const ms = Date.now() - t0
    const chars = r.content.trim().length
    if (!chars) {
      return {
        ok: false,
        ms,
        contentChars: 0,
        reasoningChars: r.reasoning?.length ?? 0,
        finish: r.finish_reason,
        verdict: `空正文（reasoning ${r.reasoning?.length ?? 0} 字 / finish=${r.finish_reason}）`,
      }
    }
    try {
      const j = JSON.parse(r.content.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()) as {
        questions?: unknown[]
      }
      const n = Array.isArray(j.questions) ? j.questions.length : 0
      return {
        ok: n >= 3,
        ms,
        contentChars: chars,
        reasoningChars: r.reasoning?.length ?? 0,
        finish: r.finish_reason,
        verdict: `JSON 合法 / ${n} 题`,
      }
    } catch {
      return {
        ok: false,
        ms,
        contentChars: chars,
        reasoningChars: r.reasoning?.length ?? 0,
        finish: r.finish_reason,
        verdict: `JSON 坏了（${chars}B）`,
      }
    }
  } catch (e) {
    const c = classifyErr(e)
    return {
      ok: false,
      ms: Date.now() - t0,
      contentChars: 0,
      reasoningChars: 0,
      verdict: c.verdict,
      err: c.err,
      ...(c.status ? { status: c.status } : {}),
    }
  }
}

interface Row {
  id: string
  light?: Res
  heavy?: Res
  /** 第一次失败、重试后成功 → 说明是上游抖动而非模型不可用 */
  flakyLight?: boolean
  flakyHeavy?: boolean
}

async function main(): Promise<void> {
  const t0all = Date.now()
  const mr = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${API_KEY}` } })
  if (!mr.ok) {
    console.error(`列目录失败 HTTP ${mr.status}`)
    process.exit(1)
  }
  const all = ((await mr.json()) as { data: Array<{ id: string }> }).data
    .map((m) => m.id)
    .sort()

  const chatModels = all.filter((id) => !NOT_GENERAL_CHAT.test(id))
  const skipped = all.filter((id) => NOT_GENERAL_CHAT.test(id))
  const targets = ONLY ? chatModels.filter((id) => ONLY.some((o) => id.includes(o))) : chatModels

  console.log(`目录 ${all.length} 个｜通用对话候选 ${chatModels.length} 个｜本次实测 ${targets.length} 个`)
  console.log(`跳过 ${skipped.length} 个专用模型（安全/解析/检索/语音等，chat 探针对它们无意义）`)
  console.log(`档位1 轻量 ${LIGHT_TIMEOUT / 1000}s / 1024 tokens；档位2 真抽题 ${HEAVY_TIMEOUT / 1000}s / 8192 tokens`)
  console.log(`串行执行（并发会让延迟不可比）\n`)

  const rows: Row[] = []
  for (let i = 0; i < targets.length; i++) {
    const id = targets[i]!
    const cfg: LLMConfig = { provider: 'nvidia', model: id, apiKey: API_KEY, baseUrl: BASE }
    const row: Row = { id }
    const tag = `[${String(i + 1).padStart(2)}/${targets.length}]`

    row.light = await light(cfg)
    console.log(
      `${row.light.ok ? '✅' : '⚠️ '} ${tag} ${id.padEnd(48)} 轻 ${(row.light.ms / 1000).toFixed(1).padStart(6)}s  ${row.light.verdict}${row.light.err ? ` | ${row.light.err.slice(0, 70)}` : ''}`,
    )

    // 轻档没过的，先重试一次再下结论：上游抖动比模型不可用常见得多
    if (!row.light.ok && RETRY_FAILED) {
      const retry = await light(cfg)
      if (retry.ok) {
        row.light = retry
        row.flakyLight = true
        console.log(`   ↻ 重试成功（上游抖动）${(retry.ms / 1000).toFixed(1)}s`)
      } else {
        console.log(`   ↻ 重试仍失败：${retry.verdict}`)
      }
    }

    // 轻档都过不了的，不再浪费 4 分钟跑重档
    if (row.light.ok && !LIGHT_ONLY) {
      row.heavy = await heavy(cfg)
      console.log(
        `   ${row.heavy.ok ? '✅' : '⚠️ '} ${tag} ${''.padEnd(48)} 重 ${(row.heavy.ms / 1000).toFixed(1).padStart(6)}s  ${row.heavy.verdict}`,
      )
    }
    rows.push(row)
  }

  // ── 报表 ────────────────────────────────────────────────────────────────
  const okLight = rows.filter((r) => r.light?.ok)
  const okHeavy = rows.filter((r) => r.heavy?.ok)
  const dead = rows.filter((r) => r.light && !r.light.ok)

  const secs = (ms?: number): string => (ms === undefined ? '-' : (ms / 1000).toFixed(1) + 's')
  const md: string[] = []
  md.push(`# NVIDIA 全量对话模型实测（${new Date().toISOString()}）`)
  md.push('')
  md.push(
    `目录 ${all.length} 个｜通用对话候选 ${chatModels.length} 个｜实测 ${rows.length} 个｜跳过专用模型 ${skipped.length} 个｜总耗时 ${((Date.now() - t0all) / 1000 / 60).toFixed(1)} 分钟`,
  )
  md.push('')
  md.push('## 结论')
  md.push('')
  md.push(`- **能出正文**：${okLight.length} / ${rows.length}`)
  md.push(`- **能真抽题（JSON 合法且 ≥3 题）**：${okHeavy.length} / ${okLight.length || 1}（仅对轻档通过的模型测）`)
  md.push(`- **确定不可用**：${dead.length} 个`)
  md.push('')
  md.push('> 档位 1 = 1024 tokens / 90s 的轻问句；档位 2 = 真抽题 prompt / 8192 tokens / 240s。')
  md.push('> 轻档失败**不代表**模型坏——先看是不是 404（账号无权）/ 超时 / 空正文。')
  md.push('')
  md.push('| 模型 | 轻档 | 轻延迟 | 重档(抽题) | 重延迟 | reasoning | 说明 |')
  md.push('|------|------|--------|-----------|--------|-----------|------|')
  for (const r of rows) {
    const l = r.light
    const h = r.heavy
    md.push(
      `| ${r.id} | ${l?.ok ? '✅' : '❌'} | ${secs(l?.ms)} | ${h ? (h.ok ? '✅' : '❌') : '-'} | ${secs(h?.ms)} | ` +
        `${l?.reasoningChars ? `${l.reasoningChars} 字` : '0'} | ` +
        `${(h?.verdict ?? l?.verdict ?? '').replace(/\|/g, '/')}${r.flakyLight ? '（重试后可用）' : ''} |`,
    )
  }
  md.push('')
  md.push(`## 跳过的专用模型（${skipped.length}）`)
  md.push('')
  md.push(skipped.map((s) => `\`${s}\``).join('、'))
  md.push('')
  md.push('这些模型用通用 chat 消息去问，返回的 400/500 说明「问错了」而不是「模型坏了」，')
  md.push('因此不计入成功率。真要评估它们得用各自的专用输入格式。')

  const out = md.join('\n')
  writeFileSync(join(process.cwd(), '.cache', 'nvidia-chat-all.md'), out, 'utf8')
  writeFileSync(
    join(process.cwd(), '.cache', 'nvidia-chat-all.json'),
    JSON.stringify({ at: new Date().toISOString(), rows, skipped }, null, 2),
    'utf8',
  )
  console.log(`\n${out}`)
  console.log('\n→ .cache/nvidia-chat-all.md / .cache/nvidia-chat-all.json')
}

await main()