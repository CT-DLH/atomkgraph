// NVIDIA 端点模型可用性 + 延迟实测（R61 配套工具）
//
// 为什么不是「发一句『你好』看它回不回」：
//   `.env` 里 5 个模型各司其职——抽题、拆解、讲解答疑、视觉转写、可视化生成。
//   它们对模型的要求完全不同（长 JSON 输出 / 非推理 / 能看图 / 几十 KB HTML），
//   「能回两个字」的探针在 2026-10-27 已经骗过一次人：bolt 短请求 24s 正常，
//   换成长 JSON 就必然失败。
//
// 所以这个脚本用**项目里的真 prompt、真参数、真超时**打真调用点：
//   ① chat  短问答（讲解答疑的最小形态）
//   ② chat  EXPLAIN_SYSTEM_PROMPT 讲解生成（要 150-400 字 Markdown + span 标记）
//   ③ extract 抽题 QUESTION_EXTRACT_SYSTEM_PROMPT（要长 JSON，json_object）
//   ④ split 拆解 SPLIT_SYSTEM_PROMPT（要嵌套 JSON）
//   ⑤ viz   可视化 VIZ_GEN_SYSTEM_PROMPT（要 5KB+ 自包含 HTML，超时 600s）
//   ⑥ vision 视觉转写（要图片 + JSON，超时 300s）
//   ⑦ embedding（要 2048 维向量，input_type 区分 query/passage）
//
// 每个模型每项跑 REPEAT 次，统计 min/median/max——**只跑一次的数字没有意义**，
// 上游抖动的量级常常比模型间的差异还大。
//
// 用法：
//   npx tsx scripts/bench-nvidia-models.ts                 # 全部任务 × 全部模型
//   npx tsx scripts/bench-nvidia-models.ts --tasks chat,extract
//   npx tsx scripts/bench-nvidia-models.ts --models a,b --repeat 3
//   npx tsx scripts/bench-nvidia-models.ts --list          # 只列目录

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { chatDetailed, type LLMConfig, type ChatMessage, type ContentPart } from '../../packages/core/src/llm/client.js'
import { QUESTION_EXTRACT_SYSTEM_PROMPT, buildQuestionExtractUserPrompt } from '../../packages/core/src/llm/question-extract-prompt.js'
import { SPLIT_SYSTEM_PROMPT, buildSplitUserPrompt } from '../../packages/core/src/llm/split-prompt.js'
import { EXPLAIN_SYSTEM_PROMPT, buildExplainUserPrompt } from '../../packages/core/src/llm/explain-prompt.js'
import { VIZ_GEN_SYSTEM_PROMPT, buildVizGenPrompt } from '../../packages/core/src/llm/visualize-prompt.js'
import { embedTexts } from '../../packages/core/src/llm/embedding.js'

// ── 环境 ──────────────────────────────────────────────────────────────────
process.loadEnvFile(join(process.cwd(), '.env'))
const API_KEY = process.env.NVIDIA_API_KEY ?? ''
const BASE = 'https://integrate.api.nvidia.com/v1'
if (!API_KEY) {
  console.error('NVIDIA_API_KEY 未配置')
  process.exit(1)
}

// ── 参数 ──────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const argOf = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const has = (name: string): boolean => argv.includes(`--${name}`)
const REPEAT = Number(argOf('repeat') ?? 2)
const ONLY_TASKS = argOf('tasks')?.split(',').map((s) => s.trim()).filter(Boolean)
const ONLY_MODELS = argOf('models')?.split(',').map((s) => s.trim()).filter(Boolean)

// 与 .env 现状对齐，外加目录里的同族候选：
//   split/chat 的 minimax 慢得离谱 → 找有没有更快的非推理替身
//   viz 的 bolt 是当前唯一能写 5KB+ HTML 的 → 看还有没有更稳的
const CANDIDATES: Record<string, string> = {
  // .env 现役
  'env.split/chat': 'minimaxai/minimax-m3.1-flash',
  'env.vision': 'z-ai/glm-5.3-flash',
  'env.viz': 'nvidia/nemotron-3.5-bolt-e4b',
  // 同族候选
  'cand.lightning': 'nvidia/nemotron-3.5-lightning-30b-a3b',
  'cand.nano-omni': 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'cand.super-120b': 'nvidia/nemotron-3-super-120b-a12b',
  'cand.nemotron-nano-30b': 'nvidia/nemotron-nano-3-30b-a3b',
  'cand.deepseek-v4.1': 'deepseek-ai/deepseek-v4.1-flash',
  'cand.gpt-oss-20b': 'openai/gpt-oss-20b',
  'cand.llama-3.1-70b': 'nvidia/llama-3.1-nemotron-70b-instruct',
  'cand.mistral-large': 'mistralai/mistral-large',
  'cand.mistral-nemo': 'nv-mistralai/mistral-nemo-12b-instruct',
  'cand.llama-3.2-11b-vision': 'meta/llama-3.2-11b-vision-instruct',
  'cand.glm-5.3-flash': 'z-ai/glm-5.3-flash',
  'cand.bolt-e4b': 'nvidia/nemotron-3.5-bolt-e4b',
  'cand.minimax': 'minimaxai/minimax-m3.1-flash',
}

// ── 真实载荷 ──────────────────────────────────────────────────────────────
// 一道真实的计算机网络选择题（来自 .cache/e2e 的真实卷子片段），带 OCR 噪声：
// 「A。 各自独立」这种全角句号是真实卷子里就有的，模型得扛得住。
const PAPER_EXCERPT = `一、单项选择题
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

const MATERIAL_EXCERPT = `## 1.1.3 计算机网络的分类

按覆盖范围可分为局域网（LAN）、城域网（MAN）、广域网（WAN）。
局域网覆盖范围通常在一个房间、一栋楼或校园内，传输速率高、时延低、误码率低。
城域网的覆盖范围介于局域网和广域网之间，通常覆盖一个城市。
广域网覆盖范围可达一个国家或洲际，传输速率相对较低。

按拓扑结构可分为总线型、星型、环型、网状型。
星型拓扑以中心节点为核心，便于管理但中心节点是单点故障。
网状拓扑可靠性高，但布线成本和控制复杂度也最高。`

const EXPLAIN_TOPIC = {
  title: '星型拓扑的单点故障',
  parentTitle: '计算机网络的分类',
  childTitles: ['中心节点故障的影响', '与网状拓扑的可靠性对比'],
}

/** 判定阶段判为「值得做交互演示」的典型知识点（可视化生成的真实输入）。 */
const VIZ_TOPIC = {
  title: '页面置换算法的缺页次数对比',
  content: `给定访问序列 7,0,1,2,0,3,0,4,2,3,0,3,2，页框数为 3。

FIFO（先进先出）：淘汰最早进入内存的页。缺页 15 次。
LRU（最近最久未使用）：淘汰最久没有被访问的页。缺页 12 次。
OPT（最佳置换）：淘汰未来最长时间不再被访问的页。缺页 9 次。

三者都从「空页框」开始，前 3 次访问必然缺页。
Belady 异常：FIFO 在增加页框数时缺页次数反而可能上升，LRU 与 OPT 不会。`,
}

const VISION_USER = '逐字转录第 1 页。（这一页没有可用的文本层，全部内容请从图片读取。）'

/** 找一张真实页面图片做视觉探针。 */
function findImage(): string | null {
  const cands = [
    '.cache/e2e/png/p0001.png',
    '.cache/vision-test/p1.png',
    '.cache/tmp/p22-crop2.png',
  ]
  for (const c of cands) {
    const p = join(process.cwd(), c)
    if (existsSync(p)) return p
  }
  return null
}

// ── 任务定义 ──────────────────────────────────────────────────────────────
interface TaskResult {
  ok: boolean
  ms: number
  bytes: number
  finish: string | null
  reasoningChars: number
  /** 失败原因（人话） */
  err?: string
  /** 业务判据的结论：比如「JSON 合法」「有交互」「有 canvas」 */
  verdict?: string
}

interface Task {
  id: string
  label: string
  /** 这个任务真正对应的 .env 变量，报表里要标出来 */
  envVar: string
  timeoutMs: number
  maxTokens: number
  /** 只对这一类模型有意义（如 vision 只有视觉模型能跑） */
  run: (cfg: LLMConfig, chat: typeof chatDetailed) => Promise<TaskResult>
}

const now = () => Date.now()

function makeChatTask(
  id: string,
  label: string,
  envVar: string,
  messages: ChatMessage[],
  opts: { maxTokens: number; timeoutMs: number; json?: boolean; temperature?: number },
  judge: (r: { content: string; finish_reason: string | null; reasoning?: string; truncated: boolean }) => {
    ok: boolean
    verdict: string
  },
): Task {
  return {
    id,
    label,
    envVar,
    timeoutMs: opts.timeoutMs,
    maxTokens: opts.maxTokens,
    run: async (cfg, chat) => {
      const t0 = now()
      try {
        const r = await chat(cfg, messages, {
          maxTokens: opts.maxTokens,
          timeoutMs: opts.timeoutMs,
          ...(opts.json !== undefined ? { json: opts.json } : {}),
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        })
        const verdict = judge(r)
        return {
          ok: verdict.ok,
          ms: now() - t0,
          bytes: Buffer.byteLength(r.content, 'utf8'),
          finish: r.finish_reason,
          reasoningChars: r.reasoning?.length ?? 0,
          verdict: verdict.verdict,
        }
      } catch (e) {
        return {
          ok: false,
          ms: now() - t0,
          bytes: 0,
          finish: null,
          reasoningChars: 0,
          err: shortErr(e),
        }
      }
    },
  }
}

function shortErr(e: unknown): string {
  const err = e as { code?: string; message?: string; detail?: { status?: number; raw?: string } }
  const parts = [err.code, err.message].filter(Boolean)
  if (err.detail?.status) parts.push(`HTTP ${err.detail.status}`)
  if (err.detail?.raw) parts.push(err.detail.raw.slice(0, 90))
  return parts.join(' | ').slice(0, 220)
}

const TASKS: Task[] = [
  // ① 最小对话：讲解答疑 / 判题 / 评论都建立在这条之上
  makeChatTask(
    'chat',
    '短问答（讲解答疑的最小形态）',
    '-',
    [{ role: 'user', content: '用一句话解释什么是「单点故障」。' }],
    { maxTokens: 256, timeoutMs: 120_000, temperature: 0 },
    (r) => ({ ok: r.content.trim().length > 0, verdict: `${r.content.trim().length} 字` }),
  ),

  // ② 讲解生成：真 prompt、真 maxTokens（走 explain-service 的参数）
  makeChatTask(
    'explain',
    '讲解生成（EXPLAIN_SYSTEM_PROMPT，要 span 标记）',
    'LLM_CHAT_MODEL',
    [
      { role: 'system', content: EXPLAIN_SYSTEM_PROMPT },
      { role: 'user', content: buildExplainUserPrompt(EXPLAIN_TOPIC) },
    ],
    { maxTokens: 2048, timeoutMs: 120_000, temperature: 0 },
    (r) => {
      const hasKp = /class="kp"/.test(r.content)
      const hasBlank = /==.+?==/.test(r.content)
      return {
        ok: r.content.trim().length > 0,
        verdict: `${r.content.trim().length} 字 kp=${hasKp} 挖空=${hasBlank}`,
      }
    },
  ),

  // ③ 抽题：这是录入流水线的主战场，要长 JSON + json_object
  makeChatTask(
    'extract',
    '抽题（QUESTION_EXTRACT_SYSTEM_PROMPT，json_object）',
    'LLM_SPLIT_MODEL',
    [
      { role: 'system', content: QUESTION_EXTRACT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: buildQuestionExtractUserPrompt(
          PAPER_EXCERPT,
          '这是试卷原文第 1 块（全文共 1 块）。一块里通常有多道题，请逐题识别：不要漏题，也不要把相邻两题合成一题。',
        ),
      },
    ],
    { maxTokens: 8192, timeoutMs: 180_000, json: true, temperature: 0 },
    (r) => {
      if (!r.content.trim()) return { ok: false, verdict: '空正文' }
      try {
        const j = JSON.parse(r.content.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()) as {
          questions?: unknown[]
        }
        const n = Array.isArray(j.questions) ? j.questions.length : 0
        // 真实判据：3 道题就得抽出 3 道，抽 1 道也算没干完活
        return { ok: n >= 3, verdict: `JSON 合法 / ${n} 题` }
      } catch {
        return { ok: false, verdict: `JSON 坏了（${r.content.length}B）` }
      }
    },
  ),

  // ④ 拆解：要嵌套 JSON
  makeChatTask(
    'split',
    '知识点拆解（SPLIT_SYSTEM_PROMPT，嵌套 JSON）',
    'LLM_SPLIT_MODEL',
    [
      { role: 'system', content: SPLIT_SYSTEM_PROMPT },
      { role: 'user', content: buildSplitUserPrompt(MATERIAL_EXCERPT) },
    ],
    { maxTokens: 8192, timeoutMs: 180_000, json: true, temperature: 0 },
    (r) => {
      if (!r.content.trim()) return { ok: false, verdict: '空正文' }
      try {
        const j = JSON.parse(r.content.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()) as {
          children?: unknown[]
        }
        const n = Array.isArray(j.children) ? j.children.length : 0
        return { ok: n >= 1, verdict: `JSON 合法 / ${n} 个顶层节点` }
      } catch {
        return { ok: false, verdict: `JSON 坏了（${r.content.length}B）` }
      }
    },
  ),

  // ⑤ 可视化生成：要 5KB+ 自包含 HTML。这是最重的一档，超时给 600s（与 visualize-service 一致）
  makeChatTask(
    'viz',
    '可视化生成（VIZ_GEN_SYSTEM_PROMPT，要自包含 HTML）',
    'LLM_VIZ_MODEL',
    [
      { role: 'system', content: VIZ_GEN_SYSTEM_PROMPT },
      {
        role: 'user',
        content: buildVizGenPrompt({
          title: VIZ_TOPIC.title,
          content: VIZ_TOPIC.content,
          verdict: {
            worth: true,
            kind: 'algorithm',
            reason: '三种算法的缺页次数可对比',
            plan: '做一个表格 + 逐步演示访问序列，标出每次是否缺页，最后给出三者缺页总数对比。',
          },
        }),
      },
    ],
    { maxTokens: 8192, timeoutMs: 600_000, temperature: 0.3 },
    (r) => {
      const c = r.content
      const doctype = /<!DOCTYPE\s+html/i.test(c)
      const hasScript = /<script/i.test(c)
      const external = /(?:src|href)\s*=\s*["'](?:https?:)?\/\//i.test(c)
      const bytes = Buffer.byteLength(c, 'utf8')
      const clean = (c.match(/^<!--TITLE:.*?-->/m) ?? [])[0] ? true : false
      const ok = doctype && hasScript && !external && bytes > 3000
      return {
        ok,
        verdict: `${bytes}B doctype=${doctype} script=${hasScript} 外链=${external} 注释头=${clean} finish=${r.finish_reason}`,
      }
    },
  ),
]

// ── 视觉探针（单独，因为消息结构不同） ────────────────────────────────────
const IMAGE_PATH = findImage()
if (IMAGE_PATH) {
  const dataUrl = `data:image/png;base64,${readFileSync(IMAGE_PATH).toString('base64')}`
  const content: ContentPart[] = [
    { type: 'text', text: VISION_USER },
    { type: 'image_url', image_url: { url: dataUrl } },
  ]
  TASKS.push(
    makeChatTask(
      'vision',
      `视觉转写（${IMAGE_PATH.split(/[\\/]/).pop()}，要 JSON 转写）`,
      'LLM_VISION_MODEL',
      [
        {
          role: 'system',
          content:
            '你是文档 OCR 引擎。看**页面图片**，把这一页逐字转录出来，并用 JSON 回答。\n' +
            '输出格式：{"text":"逐字转录（Markdown）","unsure":0,"notes":""}。不确定的符号写 ⟦?⟧，不要猜。',
        },
        { role: 'user', content },
      ],
      { maxTokens: 4096, timeoutMs: 300_000, json: true, temperature: 0 },
      (r) => {
        const chars = r.content.trim().length
        if (!chars) return { ok: false, verdict: '空正文' }
        try {
          const j = JSON.parse(r.content.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()) as {
            text?: string
          }
          const n = (j.text ?? '').length
          return { ok: n >= 50, verdict: `JSON 合法 / 转写 ${n} 字` }
        } catch {
          return { ok: false, verdict: `JSON 坏了（${chars}B）` }
        }
      },
    ),
  )
}

// ── embedding 探针 ────────────────────────────────────────────────────────
const EMBED_TASK = {
  id: 'embed',
  async run(): Promise<TaskResult> {
    const cfg = {
      provider: 'nvidia' as const,
      model: process.env.EMBEDDING_MODEL ?? 'nvidia/nemotron-3-embed-1b',
      apiKey: API_KEY,
      baseUrl: BASE,
    }
    const t0 = now()
    try {
      // 批量形态：索引重建就是这么调的（一次 8 条），能顺带量出批量的边际成本
      const vecs = await embedTexts(
        cfg,
        [
          '计算机网络可被理解为由自治的计算机互连起来的集合体',
          '星型拓扑的单点故障',
          '页面置换算法 LRU 与 FIFO 的缺页次数对比',
          '进程的三种基本状态',
          '时间片耗尽导致运行态转换为就绪态',
          '雅可比行列式的定义与展开式',
          'TCP 三次握手的目的是同步序列号',
          '数据库事务的 ACID 特性',
        ],
        'passage',
      )
      const dim = vecs[0]?.length ?? 0
      return {
        ok: vecs.length === 8 && dim > 0,
        ms: now() - t0,
        bytes: dim * 4 * vecs.length,
        finish: null,
        reasoningChars: 0,
        verdict: `8 条 / ${dim} 维`,
      }
    } catch (e) {
      return { ok: false, ms: now() - t0, bytes: 0, finish: null, reasoningChars: 0, err: shortErr(e) }
    }
  },
}

// ── 跑 ────────────────────────────────────────────────────────────────────
interface Row {
  model: string
  task: string
  label: string
  envVar: string
  runs: TaskResult[]
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

async function main(): Promise<void> {
  // 只列目录
  if (has('list')) {
    const r = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${API_KEY}` } })
    const j = (await r.json()) as { data: Array<{ id: string }> }
    for (const m of j.data) console.log(m.id)
    return
  }

  const entries = Object.entries(CANDIDATES).filter(
    ([, model]) => !ONLY_MODELS || ONLY_MODELS.some((x) => model.includes(x)),
  )
  const tasks = TASKS.filter((t) => !ONLY_TASKS || ONLY_TASKS.includes(t.id))
  const embedTasks = !ONLY_TASKS || ONLY_TASKS.includes('embed') ? [EMBED_TASK] : []

  console.log(`NVIDIA 端点：${BASE}`)
  console.log(`模型 ${entries.length} 个 × 任务 ${tasks.length + embedTasks.length} 个 × 重复 ${REPEAT} 次`)
  console.log(`（每项按项目里的真 prompt / 真参数 / 真超时打真调用点）\n`)

  const rows: Row[] = []

  for (const [tag, model] of entries) {
    const cfg: LLMConfig = { provider: 'nvidia', model, apiKey: API_KEY, baseUrl: BASE }
    console.log(`── ${tag.padEnd(24)} ${model}`)

    for (const task of tasks) {
      const runs: TaskResult[] = []
      for (let i = 0; i < REPEAT; i++) {
        const r = await task.run(cfg, chatDetailed)
        runs.push(r)
        const last = runs[runs.length - 1]!
        console.log(
          `   ${last.ok ? '✅' : '❌'} ${task.id.padEnd(8)} #${i + 1} ` +
            `${(last.ms / 1000).toFixed(1).padStart(7)}s  ${last.verdict ?? last.err ?? ''}`,
        )
        // 第一次就确定性失败（404 / 鉴权）→ 不必再跑第二轮白等
        if (!last.ok && /HTTP 40[134]/.test(last.err ?? '')) break
      }
      rows.push({ model, task: task.id, label: task.label, envVar: task.envVar, runs })
    }

    // embedding 只对 embedding 模型有意义，但列在同一张表里便于对照
    for (const et of embedTasks) {
      if (tag !== 'env.split/chat' && !/embed/i.test(model)) continue
      const runs: TaskResult[] = []
      for (let i = 0; i < REPEAT; i++) runs.push(await et.run())
      const last = runs[runs.length - 1]!
      console.log(
        `   ${last.ok ? '✅' : '❌'} ${et.id.padEnd(8)} ${(last.ms / 1000).toFixed(1).padStart(7)}s  ${last.verdict ?? last.err ?? ''}`,
      )
      rows.push({ model, task: et.id, label: 'embedding 批量（8 条）', envVar: 'EMBEDDING_MODEL', runs })
    }
    console.log('')
  }

  // ── 报表 ────────────────────────────────────────────────────────────────
  const outDir = join(process.cwd(), '.cache')
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  const lines: string[] = []
  lines.push(`# NVIDIA 端点模型延迟实测（${new Date().toISOString()}）`)
  lines.push('')
  lines.push(`端点 ${BASE} · 重复 ${REPEAT} 次 · 每项用项目真 prompt / 真参数 / 真超时`)
  lines.push('')
  lines.push('| 任务 | 对应配置 | 模型 | 成功 | 最短 | 中位 | 最长 | 输出 | 判据 |')
  lines.push('|------|----------|------|------|------|------|------|------|------|')

  for (const row of rows) {
    const oks = row.runs.filter((r) => r.ok)
    const times = row.runs.map((r) => r.ms)
    const last = row.runs[row.runs.length - 1]!
    const bytes = oks.length ? Math.max(...oks.map((o) => o.bytes)) : 0
    lines.push(
      `| ${row.task} | \`${row.envVar}\` | ${row.model} | ${oks.length}/${row.runs.length} | ` +
        `${(Math.min(...times) / 1000).toFixed(1)}s | ${(median(times) / 1000).toFixed(1)}s | ` +
        `${(Math.max(...times) / 1000).toFixed(1)}s | ${bytes ? `${(bytes / 1024).toFixed(1)}KB` : '-'} | ` +
        `${last.verdict ?? last.err ?? ''} |`,
    )
  }
  lines.push('')
  const report = lines.join('\n')
  writeFileSync(join(outDir, 'nvidia-bench.md'), report, 'utf8')
  writeFileSync(
    join(outDir, 'nvidia-bench.json'),
    JSON.stringify({ at: new Date().toISOString(), repeat: REPEAT, rows }, null, 2),
    'utf8',
  )
  console.log(report)
  console.log('\n→ .cache/nvidia-bench.md / .cache/nvidia-bench.json')
}

await main()
