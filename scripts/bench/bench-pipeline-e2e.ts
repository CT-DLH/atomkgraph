// 真实流水线端到端延迟（R61）
//
// 为什么走 core 而不是 HTTP：
//   SPLIT/VIZ 的模型配置是 `process.env` 在 **server 启动时**读进来的（`process.loadEnvFile`），
//   改 .env 必须重启 server 才生效。而要横向比较「哪个模型跑流水线更快」就得反复换模型，
//   每次重启 server 既不现实也会让数据库连接抖动。
//   `extractQuestions` / `extractOutlineKnowledge` 都接受显式 `cfg`，所以这里直接注入配置，
//   把「模型」变成可比较的自变量——这正是本轮要回答的问题。
//   （HTTP 层本身的正确性由 `pnpm run verify:ingest` 那一套覆盖，不在这里重复。）
//
// 测的是**真实素材 + 真实 prompt + 真实分批**，不是玩具输入：
//   题目链路：5 道题的卷子片段（含真实 OCR 噪声，如「A。 各自独立」）
//   知识链路：两节讲义（含子节），走 buildOutline → extractOutlineKnowledge
//
// 用法：
//   npx tsx scripts/bench-pipeline-e2e.ts                     # 用当前 .env 的 SPLIT 配置
//   npx tsx scripts/bench-pipeline-e2e.ts --models bolt,laguna,nano-omni
//   npx tsx scripts/bench-pipeline-e2e.ts --repeat 2

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatDetailed, loadConfig, type LLMConfig } from '../../packages/core/src/llm/client.js'
import { segmentDocument } from '../../packages/core/src/ingest/segment.js'
import { extractQuestions } from '../../packages/core/src/ingest/extract.js'
import { buildOutline, flattenOutline } from '../../packages/core/src/ingest/outline.js'
import { extractOutlineKnowledge } from '../../packages/core/src/ingest/extract-knowledge.js'
import { createHash } from 'node:crypto'
import type { ParsedDocument } from '../../packages/core/src/ingest/parse.js'

process.loadEnvFile(join(process.cwd(), '.env'))
const BASE = 'https://integrate.api.nvidia.com/v1'
const API_KEY = process.env.NVIDIA_API_KEY ?? ''

const argv = process.argv.slice(2)
const argOf = (n: string): string | undefined => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const REPEAT = Math.max(1, Number(argOf('repeat') ?? 1))

/**
 * 候选模型。默认先跑「当前 .env 配的」，再跑全量扫描里胜出的几个，
 * 这样报表第一行就是「你现在用的这套到底行不行」。
 */
const CANDIDATES: Record<string, string> = {
  'env.split': process.env.LLM_SPLIT_MODEL ?? 'minimaxai/minimax-m3.1-flash',
  bolt: 'nvidia/nemotron-3.5-bolt-e4b',
  laguna: 'poolside/laguna-xs-2.1',
  'nano-omni': 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  ultra: 'nvidia/nemotron-3-ultra-550b-a55b',
  'super-vl': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  glm: 'z-ai/glm-5.3-flash',
}
const ONLY = argOf('models')?.split(',').map((s) => s.trim()).filter(Boolean)

// ── 真实素材 ──────────────────────────────────────────────────────────────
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

/**
 * 讲义素材必须长成 `buildOutline` 认的样子，否则会「没切出正文段」而不是报错。
 *
 * 这是真实解析产物的形态（不是 Markdown）：
 *   · 章标题是 `第1章xxx`，节标题是 `1.1.3xxx`——**编号和标题之间没有空格、没有 `##`**；
 *   · `SECTION_RE` 硬性要求编号后紧跟非数字非空白字符，所以 `1.1.3 计算机网络的分类`
 *     （带空格）能过，但 `## 1.1.3 ...` 过不了（`#` 会挡住）。
 *   · `findBodyStart` 要求「标题行的下一行是 ≥25 字的正文」，否则整行被当目录丢掉。
 *   写这个夹具时踩过一次：用 `## 1.1.3` 的 Markdown 写法，结果是所有段都切不出来，
 *   6 个模型一致报「没切出正文段」——看起来像 6 个模型全坏，其实是素材不合规。
 */
const MATERIAL = `第1章计算机网络概述

1.1计算机网络概述

1.1.3计算机网络的分类

按覆盖范围可分为局域网（LAN）、城域网（MAN）、广域网（WAN）。局域网覆盖范围通常在一个房间、一栋楼或校园内，传输速率高、时延低、误码率低。城域网的覆盖范围介于局域网和广域网之间，通常覆盖一个城市。广域网覆盖范围可达一个国家或洲际，传输速率相对较低。按拓扑结构可分为总线型、星型、环型、网状型。星型拓扑以中心节点为核心，便于管理但中心节点是单点故障。网状拓扑可靠性高，但布线成本和控制复杂度也最高。

1.1.4计算机网络的性能指标

带宽指链路能传送数据的最高速率，单位是 bit/s。时延由发送时延、传播时延、处理时延和排队时延四部分组成。往返时间 RTT 指从发送方发出数据到收到确认所经历的时间。吞吐量指单位时间内通过某个网络的实际数据量。`

function asDoc(markdown: string, title: string): ParsedDocument {
  return {
    title,
    file_path: '',
    markdown,
    pages: [{ page: 1, text: markdown, char_count: markdown.length, images: 0, source: 'text_layer' }],
    scan_pages: [],
    warnings: [],
    content_hash: createHash('sha256').update(markdown).digest('hex'),
  }
}

interface Step {
  model: string
  pipeline: string
  ok: boolean
  ms: number
  detail: string
  calls?: number
}

const steps: Step[] = []
function rec(model: string, pipeline: string, ok: boolean, ms: number, detail: string, calls?: number): void {
  steps.push({ model, pipeline, ok, ms, detail, ...(calls !== undefined ? { calls } : {}) })
  console.log(`   ${ok ? '✅' : '❌'} ${pipeline.padEnd(12)} ${(ms / 1000).toFixed(1).padStart(7)}s  ${detail}`)
}

/** A. 题目链路：切段 → 抽题。抽题内部会按 batchSize 串行多次调用。 */
async function runQuestions(cfg: LLMConfig): Promise<void> {
  const doc = asDoc(PAPER, 'bench-paper')
  const segs = segmentDocument(doc, 'paper')
  const t0 = Date.now()
  try {
    const res = await extractQuestions(segs, { cfg, chat: chatDetailed, temperature: 0 })
    const ms = Date.now() - t0
    const d = res as { questions?: unknown[]; issues?: unknown[]; stats?: { llm_calls?: number } }
    const n = d.questions?.length ?? 0
    rec(
      cfg.model,
      '抽题',
      n >= 5,
      ms,
      `${n}/5 题 · ${segs.length} 段 · issues=${d.issues?.length ?? 0}`,
      d.stats?.llm_calls,
    )
  } catch (e) {
    rec(cfg.model, '抽题', false, Date.now() - t0, `${(e as Error).message}`.slice(0, 120))
  }
}

/** B. 知识点链路：章节目录 → 逐节抽取。真实链路每节至少一次调用（+ 导读 + 整形）。 */
async function runKnowledge(cfg: LLMConfig): Promise<void> {
  const doc = asDoc(MATERIAL, 'bench-material')
  const flat = flattenOutline(buildOutline(doc, { maxLevel: 2 }))
  const targets = flat.filter((s) => s.kind === 'content' && s.body.trim() && s.children.length === 0)
  if (targets.length === 0) {
    rec(cfg.model, '抽知识点', false, 0, '没切出正文段（素材或 maxLevel 有问题）')
    return
  }
  const t0 = Date.now()
  try {
    const res = await extractOutlineKnowledge(targets, { cfg, chat: chatDetailed })
    const ms = Date.now() - t0
    rec(
      cfg.model,
      '抽知识点',
      (res.total_nodes ?? 0) > 0,
      ms,
      `${res.total_nodes} 节点 · ${res.sections.length}/${targets.length} 节 · 失败 ${res.failures.length}`,
    )
    for (const s of res.sections) {
      console.log(
        `        · ${s.section.path.padEnd(30)} ${(s.ms / 1000).toFixed(1).padStart(6)}s  ${s.nodes.length} 节点 / ${s.chunks} 块`,
      )
    }
    // 失败原因必须打出来：只说「0 节点」等于没说——是 JSON 坏了、空正文、还是审核拒了，
    // 对应完全不同的处置（换模型 / 加预算 / 改 prompt）。
    for (const f of res.failures) {
      console.log(`        ✗ ${f.path} [${f.code}] ${f.message.slice(0, 160)}`)
    }
    for (const s of res.sections) {
      for (const w of s.warnings ?? []) console.log(`        ⚠ ${s.section.path}: ${w.slice(0, 150)}`)
    }
  } catch (e) {
    rec(cfg.model, '抽知识点', false, Date.now() - t0, `${(e as Error).message}`.slice(0, 120))
  }
}

async function main(): Promise<void> {
  const t0all = Date.now()
  const entries = Object.entries(CANDIDATES).filter(([k, m]) => !ONLY || ONLY.some((x) => k === x || m.includes(x)))
  const current = loadConfig('SPLIT')
  console.log(`当前 .env：LLM_SPLIT_MODEL=${current.model}`)
  console.log(`本次实测 ${entries.length} 个模型 × ${REPEAT} 次（真实卷子 5 题 + 真实讲义 2 节）\n`)

  for (const [tag, model] of entries) {
    const cfg: LLMConfig = { provider: 'nvidia', model, apiKey: API_KEY, baseUrl: BASE }
    console.log(`── ${tag}  ${model}`)
    for (let i = 0; i < REPEAT; i++) {
      if (i > 0) console.log(`   （第 ${i + 1} 次）`)
      await runQuestions(cfg)
      await runKnowledge(cfg)
    }
    console.log('')
  }

  // ── 报表 ────────────────────────────────────────────────────────────────
  const md: string[] = []
  md.push(`# 录入流水线端到端延迟（${new Date().toISOString()}）`)
  md.push('')
  md.push(`真实素材：${PAPER.length} 字卷子（5 题）+ ${MATERIAL.length} 字讲义（2 节）· 重复 ${REPEAT} 次`)
  md.push('')
  md.push('| 模型 | 链路 | 成功 | 耗时 | 明细 |')
  md.push('|------|------|------|------|------|')
  for (const s of steps) {
    md.push(`| ${s.model} | ${s.pipeline} | ${s.ok ? '✅' : '❌'} | ${(s.ms / 1000).toFixed(1)}s | ${s.detail} |`)
  }
  md.push('')
  md.push(`总计 ${((Date.now() - t0all) / 1000 / 60).toFixed(1)} 分钟`)
  const out = md.join('\n')
  writeFileSync(join(process.cwd(), '.cache', 'pipeline-e2e.md'), out, 'utf8')
  writeFileSync(
    join(process.cwd(), '.cache', 'pipeline-e2e.json'),
    JSON.stringify({ at: new Date().toISOString(), repeat: REPEAT, steps }, null, 2),
    'utf8',
  )
  console.log(out)
  console.log('\n→ .cache/pipeline-e2e.md / .cache/pipeline-e2e.json')
}

await main()