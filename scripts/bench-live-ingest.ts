// 「按当前 .env 配置」的真实 HTTP 录入实测（R61）
//
// 与 bench-pipeline-e2e.ts 的区别：
//   那个直接注入 cfg 来**横向比较模型**（因为 server 启动时才读 .env，换模型要重启）；
//   这个打**正在运行的 server**，用 `.env` 里此刻配的模型，回答「我现在这套配置能不能干活」。
//
// 两者都需要：只跑前者会漏掉 HTTP 层与 .env 加载路径的问题（MEMORY.md：路由层是独立失守点）；
// 只跑后者则无法比较模型。
//
// 用法：npx tsx scripts/bench-live-ingest.ts
//   （需 server:3939 在跑；用 AKG_API 覆盖地址）

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

process.loadEnvFile(join(process.cwd(), '.env'))

const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'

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
C. 互相千扰D. 拥有共同的操作系统
04.在 OSI 参考模型中，负责路由选择的是（）。
A.物理层B.数据链路层C.网络层D.传输层
05.下列关于 TCP 与 UDP 的描述，正确的是（）。
A.TCP 无连接，UDP 面向连接
B.TCP 提供可靠传输，UDP 不保证
C.两者都提供流量控制
D.两者都有拥塞控制`

const MATERIAL = `第1章计算机网络概述

1.1计算机网络概述

1.1.3计算机网络的分类

按覆盖范围可分为局域网（LAN）、城域网（MAN）、广域网（WAN）。局域网覆盖范围通常在一个房间、一栋楼或校园内，传输速率高、时延低、误码率低。城域网的覆盖范围介于局域网和广域网之间，通常覆盖一个城市。广域网覆盖范围可达一个国家或洲际，传输速率相对较低。按拓扑结构可分为总线型、星型、环型、网状型。星型拓扑以中心节点为核心，便于管理但中心节点是单点故障。网状拓扑可靠性高，但布线成本和控制复杂度也最高。

1.1.4计算机网络的性能指标

带宽指链路能传送数据的最高速率，单位是 bit/s。时延由发送时延、传播时延、处理时延和排队时延四部分组成。往返时间 RTT 指从发送方发出数据到收到确认所经历的时间。吞吐量指单位时间内通过某个网络的实际数据量。`

interface Row {
  step: string
  ok: boolean
  ms: number
  detail: string
}
const rows: Row[] = []
function rec(step: string, ok: boolean, ms: number, detail: string): void {
  rows.push({ step, ok, ms, detail })
  console.log(`${ok ? '✅' : '❌'} ${step.padEnd(38)} ${(ms / 1000).toFixed(1).padStart(7)}s  ${detail}`)
}

async function post(path: string, body: unknown, timeoutMs = 900_000): Promise<{ ok: boolean; status: number; data: any; ms: number }> {
  const t0 = Date.now()
  const r = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const txt = await r.text()
  let data: any
  try {
    data = JSON.parse(txt)
  } catch {
    data = { raw: txt.slice(0, 300) }
  }
  return { ok: r.ok, status: r.status, data, ms: Date.now() - t0 }
}

async function main(): Promise<void> {
  const h = await fetch(`${API}/health`).then((r) => r.json()).catch(() => null)
  console.log(`server ${API} health=${h ? 'ok' : 'DOWN'}`)
  if (!h) process.exit(1)

  // 服务端此刻生效的配置（settings 会把 .env 接管进来）
  const s = await fetch(`${API}/api/settings`).then((r) => r.json()).catch(() => null)
  console.log(`\n服务端当前 LLM 配置：`)
  console.log(`  chat : ${JSON.stringify(s?.chat ?? null)}`)
  console.log(`  llm/split 用的是 .env 的 LLM_SPLIT_MODEL=${process.env.LLM_SPLIT_MODEL}`)
  console.log('')

  // ── 1. 抽题（真 HTTP，真 .env 配置） ────────────────────────────────────
  const ex = await post('/api/ingest/extract', { markdown: PAPER, mode: 'paper' })
  const n = ex.data?.questions?.length ?? 0
  rec(
    '抽题 /api/ingest/extract',
    ex.ok && n > 0,
    ex.ms,
    ex.ok
      ? `${n}/5 题 · ${ex.data?.segments?.length ?? 0} 段 · issues=${ex.data?.issues?.length ?? 0}`
      : `HTTP ${ex.status} ${ex.data?.error ?? ''} ${ex.data?.code ?? ''}`,
  )
  if (ex.ok && Array.isArray(ex.data?.questions)) {
    const ans = ex.data.questions.filter((q: any) => String(q.answer ?? '').trim())
    console.log(
      `     · 有答案 ${ans.length}/${n}（编造答案的检测点：R30 实测曾 10/10 全编）· needs_review ${ex.data.questions.filter((q: any) => q.needs_review).length}`,
    )
  }

  // ── 2. 真落库 + 回滚 ────────────────────────────────────────────────────
  if (ex.ok && n > 0) {
    const ap = await post('/api/ingest/apply', { questions: ex.data.questions })
    rec(
      '落库 /api/ingest/apply',
      ap.ok,
      ap.ms,
      ap.ok ? `created=${ap.data?.created} skipped=${ap.data?.skipped} batch=${ap.data?.batch_id}` : `HTTP ${ap.status} ${ap.data?.error ?? ''}`,
    )
    if (ap.ok && ap.data?.batch_id) {
      const rb = await post('/api/questions/rollback-batch', { batch_id: ap.data.batch_id })
      rec('回滚 /api/questions/rollback-batch', rb.ok, rb.ms, rb.ok ? `deleted=${rb.data?.deleted}` : '失败')
    }
  }

  // ── 3. 抽知识点 ─────────────────────────────────────────────────────────
  const kn = await post('/api/ingest/extract-knowledge', { markdown: MATERIAL, max_level: 2 })
  rec(
    '知识点 /api/ingest/extract-knowledge',
    kn.ok && (kn.data?.total_nodes ?? 0) > 0,
    kn.ms,
    kn.ok
      ? `${kn.data?.total_nodes} 节点 · ${kn.data?.sections_done}/${kn.data?.sections_planned} 节 · 失败 ${kn.data?.failures?.length ?? 0}`
      : `HTTP ${kn.status} ${kn.data?.error ?? ''} ${kn.data?.code ?? ''}`,
  )
  for (const f of kn.data?.failures ?? []) console.log(`     ✗ [${f.code}] ${String(f.message).slice(0, 150)}`)

  // ── 4. 语义检索（embedding 真实链路） ───────────────────────────────────
  const t0 = Date.now()
  const se = await fetch(`${API}/api/search?q=${encodeURIComponent('页面置换算法')}&limit=3`)
  const sed = await se.json().catch(() => null)
  rec(
    '语义检索 /api/search（embedding）',
    se.ok,
    Date.now() - t0,
    se.ok ? `${sed?.results?.length ?? 0} 条命中` : `HTTP ${se.status} ${JSON.stringify(sed).slice(0, 120)}`,
  )

  // ── 报表 ────────────────────────────────────────────────────────────────
  const md: string[] = []
  md.push(`# 按当前 .env 配置的真实录入实测（${new Date().toISOString()}）`)
  md.push('')
  md.push(`server ${API}｜LLM_SPLIT_MODEL=\`${process.env.LLM_SPLIT_MODEL}\`｜EMBEDDING_MODEL=\`${process.env.EMBEDDING_MODEL}\``)
  md.push('')
  md.push('| 步骤 | 成功 | 耗时 | 明细 |')
  md.push('|------|------|------|------|')
  for (const r of rows) md.push(`| ${r.step} | ${r.ok ? '✅' : '❌'} | ${(r.ms / 1000).toFixed(1)}s | ${r.detail} |`)
  const out = md.join('\n')
  writeFileSync(join(process.cwd(), '.cache', 'live-ingest.md'), out, 'utf8')
  writeFileSync(join(process.cwd(), '.cache', 'live-ingest.json'), JSON.stringify({ at: new Date().toISOString(), rows }, null, 2), 'utf8')
  console.log(`\n${out}`)
  console.log('→ .cache/live-ingest.md')
}

await main()