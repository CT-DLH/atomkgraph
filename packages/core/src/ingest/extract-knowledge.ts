// 知识点抽取（L2 的 material 分支）：一个章节段 → 1~4 个原子知识点 + 1 段容器导读。
//
// 与题目抽取（extract.ts）刻意分开：
//   · 题目抽取**不许编造**，答案缺失就标 missing；
//   · 知识点抽取**要重述**（用自己的话讲清楚，保留术语/公式/数值），但**不许新增原文没有的结论**，
//     也不能把 OCR 错字、页眉、图片残骸带进正文——那是生料，不是知识。
//
// 拆解规则复用 `llm/split-prompt.ts`（同一套粒度标准），只在 system 末尾追加本节约束，
// 这样「知识点粒度」与手动导入保持同源，不会出现两套标准。

import type { KnowledgeType } from '@atomkgraph/shared'
import { createHash } from 'node:crypto'
import { chat, chatDetailed, loadConfig, LLMError, type LLMConfig } from '../llm/client.js'
import { SPLIT_SYSTEM_PROMPT } from '../llm/split-prompt.js'
import { withSpecRules } from '../llm/ingest-spec-prompt.js'
import { parseSplitJson, type SplitNode } from '../services/import-service.js'
import { titleKey, type FlatSection } from './outline.js'
import { shapeSectionTree } from './shape-tree.js'
import { repairKnowledgeFigures } from './knowledge-figures.js'
import type { ChatFn } from './extract.js'

/** 单次抽取的输入上限：超过就按段落切开分别抽（教材一节常 2000~5000 字）。 */
const MAX_SECTION_CHARS = 2600

/**
 * 提示词/规范版本。**改了下面的 system prompt、拆解规则或导读要求就 +1。**
 *
 * 抽取检查点（`extract-checkpoint.ts`）按它作废历史结果。不 bump 的话，改完 prompt
 * 重跑会命中旧结果——表现是「代码明明改了，输出一个字没变」，而且不报任何错。
 * 这个数字是检查点唯一的正确性依赖，改 prompt 时不要忘。
 */
export const EXTRACT_PROMPT_VERSION = 4

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex')
}

/**
 * 一节抽取结果的缓存 key。
 *
 * 必须包含**所有会改变结果的输入**：正文、标题（标题进了 system prompt）、整形开关、
 * 切块上限、maxTokens、提示词版本。少一项的表现是「改了参数却拿到旧结果」——
 * 而且不报错，比直接失败更难查。
 *
 * 放在这里而不是检查点模块：默认值（2600 字 / 8192 tokens）就在本文件，
 * 两处各写一份迟早会漂。
 */
export function sectionCacheKey(
  sec: FlatSection,
  opts: { shape?: boolean; maxSectionChars?: number; maxTokens?: number; graphHash?: string } = {},
): string {
  return sha1(
    [
      `v${EXTRACT_PROMPT_VERSION}`,
      sec.path,
      sec.title,
      String(opts.shape !== false),
      String(opts.maxSectionChars ?? MAX_SECTION_CHARS),
      String(opts.maxTokens ?? 8192),
      // 图谱骨架变了（已有知识点新增/改名），抽取结果就该变。没传时留空——
      // 测试与不启用上下文的路径拿到的是原来的 key 形状。
      opts.graphHash ?? '',
      sha1(sec.body),
    ].join('|'),
  )
}

/**
 * 导读结果的缓存 key。
 *
 * 必须与 `extractSectionGuide` 拼 payload 的方式一致（正文前 8000 字，或子节点清单
 * 「标题 + 各自前 90 字」）：两边算的不是同一段文本，就会出现「正文改了但 key 没变」，
 * 即拿旧导读覆盖新内容。
 */
export function guideCacheKey(sec: FlatSection): string {
  // 直接用真正发给模型的那段文本：拼法只有一处，key 不可能与 payload 漂
  return sha1([`g${EXTRACT_PROMPT_VERSION}`, sec.path, sha1(guideInput(sec).payload)].join('|'))
}

export interface ExtractKnowledgeOptions {
  cfg?: LLMConfig
  maxTokens?: number
  /** 单节上限，超过按空行切块多次调用 */
  maxSectionChars?: number
  /** 关掉结构整形（折叠包装层 / 平铺分组）；默认开 */
  shape?: boolean
  /** 模型替身（测试用）：同时接管拆解与结构整形两次调用 */
  chat?: ChatFn
  /**
   * 图谱现状骨架（编号 + 缩进 + 容器标记，不含正文）。
   * 注入后模型才知道库里已有哪些知识点，才可能「针对性更新」而不是又建一份。
   * 只有骨架：正文按需由语义层取，避免长提示词把推理预算吃光。
   */
  graphOutline?: string
}

export interface SectionKnowledge {
  section: FlatSection
  nodes: SplitNode[]
  /**
   * 容器导读：这一节的正文（2~4 句，模型用自己的话概括）。
   *
   * 以前容器正文直接写 `sec.body`（OCR 原文），结果是树上最先看到的、
   * 字数最多的那三个节点全是生料：`数据链路层所处的地位` 689 字里 5 处
   * `顿`（帧）、两处页眉 `522027年计算机网络复习指导`、三张图的 ASCII 残骸
   * （`应用层立用层`）。用户点开第一个节点会以为整条链路没走 AI。
   * 原文不丢：`source_path` 记着「第3章/…/3.1.1 …」，可回 PDF 追溯。
   */
  guide?: string
  /** 本节因超长被切成几块（>1 时合并结果） */
  chunks: number
  ms: number
  warnings: string[]
  /** 结构整形的结果（折叠了哪些包装层、建了哪些分组） */
  shape?: { collapsed: string[]; groups: string[]; skipped: boolean }
}

export function sectionSystemPrompt(sec: FlatSection, graphOutline?: string): string {
  const context = graphOutline
    ? `
【图谱现状（挂载点子树；编号为代码给的稳定编号）】
${graphOutline}
这些是**库里已经有**的知识点。只拆本节内容：
- 已经存在的知识点不要凭空再建一份同名副本；如果本节正是在讲它，就按本节的措辞输出，
  让后面的对回层去认领它，不要自己决定「更新谁」。
- 不要照抄上面这棵树的结构当作本节输出；它只是告诉你「图谱里已有什么」。
`
    : ''
  return withSpecRules(`${SPLIT_SYSTEM_PROMPT}${context}

【本次任务】
你拿到的是教材中的一节，标题是「${sec.title}」。请只拆这一节的内容。
1. title 不要带章节号（不要写「1.1.1」），也不要直接照抄本节标题；命名按命名规范走中英对照。
2. content 用你自己的话讲清楚：保留术语、公式、数值、协议字段名，但**不要照抄原文句子**
   （照抄的结果就是一段 OCR 生料，跟知识点图谱该有的样子不一样）。
   不要新增原文没有的结论，也不要删除公式。公式用 $...$ 或 $$...$$。
3. 原文是 OCR 结果，可能有错字（如「顿」应为「帧」、「分制」应为「分组」）。能根据上下文确定就改正，
   不确定就保留原样，不要猜；也不要把页眉、「扫一扫」「视频讲解」这类版面元素写进正文。
4. 这一节若只有一个知识主题，就只输出一个节点，不要为凑数拆分。
5. 本节末尾若是「习题精选」「答案与解析」，那是题库的料，**不要抽成知识点**。
6. 不要在整节内容外面再包一层与本节标题同义的空壳（「××概述」「××维度」「××基本概念」
   「××的分类方式」）：那是把目录当成层级，读者要点两次才够到具体知识。直接给出并列的具体知识点。
7. **配图必须保留**：正文里以 \`![\` 开头、指向 \`/api/assets/\` 的图片引用是教材原图，不是 OCR 噪音。
   重述时把它**原样**留在该图的知识点 content 里——img 链接整条照抄，一个字符都不要改、不要重写成文字描述、
   不要删、更不要自己编造链接地址。讲哪张图的知识点就带上哪张图；一节多张图时按图号分别放进对应知识点，
   不要全堆在一个节点里。（注意：正文里出现的链接就是真实地址，直接照抄那一整行即可。）`)
}

/**
 * 容器导读：章/节节点的正文。
 *
 * 与原子点分开调用，因为要求不同：原子点要「拆得准」，导读要「说得清」。
 * 混在一次调用里会让模型为了写导读而牺牲拆解粒度。
 */
const GUIDE_SYSTEM_PROMPT = `你是计算机网络教材的助教，为知识点图谱写节点导读。
输入是一节的标题，以及这一节的正文**或**子节点清单（来自 OCR，可能有错字、页眉页码，忽略它们）。
要求：
1. 用 2~4 句话写导读，说明这一节要解释什么问题、结论是什么；
2. **不要写成目录**：不要出现「本节包含 A、B、C」这种罗列，要说清它们为什么放在一起、
   沿着什么线索展开（例如「先给定义，再比较三种交换方式的时延与开销」）；
3. 用自己的话概括，不要照抄原文句子，不要复述例子细节；
4. 只输出导读正文，不要标题、不要 markdown 标题符号。`

/**
 * 拼导读的输入。抽出来是为了让**缓存 key 与实际 payload 用同一段文本**——
 * 各写一份迟早会漂，漂了的表现是「正文改了却复用旧导读」，不报错。
 */
function guideInput(sec: FlatSection): { body: string; childBrief: string; payload: string } {
  const body = sec.body.trim()
  const childBrief = (sec.children ?? [])
    .map((c) => {
      const head = c.body.replace(/\s+/g, ' ').trim().slice(0, 90)
      return `- ${c.title}${head ? `：${head}` : ''}`
    })
    .join('\n')
  // 导读要看全节，但章首/长节可能上万字：截断到 8000 字（够判断主题与结论）
  const text = body.length > 8000 ? `${body.slice(0, 8000)}\n……（后略）` : body
  const payload = body
    ? `【标题】${sec.title}\n【正文】\n${text}`
    : `【标题】${sec.title}\n【子节点清单】\n${childBrief}`
  return { body, childBrief, payload }
}

/**
 * 生成一节/章的导读。
 *
 * 容器节（`1.1`、`1.2`）的 `body` 是空的——正文都在子节里。这时不能直接放弃，
 * 否则容器正文退化成「本节包含：…」，正是「层次规范」明令禁止的目录式父节点。
 * 用子节点标题 + 各自开头一句当输入，模型仍能讲出「这一节为什么这样组织」。
 *
 * 失败语义：抛 `LLMError`，由调用方决定降级（`extractSectionKnowledge` 会记进
 * warnings 并让容器回退到「本节包含：…」）——导读毕竟只是门面，不该拖垮原子点。
 */
export async function extractSectionGuide(
  sec: FlatSection,
  opts: ExtractKnowledgeOptions = {},
): Promise<string> {
  const { body, childBrief, payload } = guideInput(sec)
  // 空正文且无子节点先判：不依赖 LLM 配置（否则没配 key 时报 NO_LLM_KEY，掩盖真正的输入问题）
  if (!body && !childBrief) {
    throw new LLMError('GUIDE_NO_INPUT', `「${sec.path}」既没有正文也没有子节点，生成不了导读。`, {})
  }
  const conf = opts.cfg ?? loadConfig('SPLIT')
  const out = await chat(
    conf,
    [
      { role: 'system', content: GUIDE_SYSTEM_PROMPT },
      { role: 'user', content: payload },
    ],
    {},
    opts.chat,
  )
  const trimmed = out.trim()
  if (!trimmed) {
    throw new LLMError('LLM_EMPTY', `「${sec.path}」的导读返回为空。`, { provider: conf.provider, model: conf.model })
  }
  return trimmed
}

/** 按空行把超长正文切块，保留段落完整性（不切句子）。 */
export function splitLongText(text: string, max: number): string[] {
  if (text.length <= max) return [text]
  const paras = text.split(/\n{2,}/)
  const out: string[] = []
  let cur = ''
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > max) {
      out.push(cur)
      cur = p
    } else {
      cur = cur ? `${cur}\n\n${p}` : p
    }
  }
  if (cur) out.push(cur)
  // 单段就超长（没有空行的密排正文）：只能硬切
  return out.flatMap((p) => (p.length <= max * 1.5 ? [p] : hardSplit(p, max)))
}

function hardSplit(text: string, max: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += max) out.push(text.slice(i, i + max))
  return out
}

function userPrompt(sec: FlatSection, text: string, part: number, parts: number): string {
  const head =
    parts > 1
      ? `【本节标题】${sec.title}\n【第 ${part}/${parts} 块】只拆这一块，不要重复其他块的内容。\n`
      : `【本节标题】${sec.title}\n`
  return `${head}【正文】\n---\n${text}\n---`
}

/**
 * 抽取一节的知识点。
 *
 * 失败语义：任何一块返回空正文 / 截断 / 坏 JSON → 抛 `LLMError`，
 * **不冒充成功**（空数组会让上层以为「这节没有知识点」，比报错更难发现）。
 */
export async function extractSectionKnowledge(
  sec: FlatSection,
  opts: ExtractKnowledgeOptions = {},
): Promise<SectionKnowledge> {
  const conf = opts.cfg ?? loadConfig('SPLIT')
  const maxTokens = opts.maxTokens ?? 8192
  const maxChars = opts.maxSectionChars ?? MAX_SECTION_CHARS
  const t0 = Date.now()
  const warnings: string[] = []

  const pieces = splitLongText(sec.body, maxChars)
  const nodes: SplitNode[] = []
  for (let i = 0; i < pieces.length; i++) {
    const msgs: Array<{ role: 'system' | 'user'; content: string }> = [
      { role: 'system', content: sectionSystemPrompt(sec, opts.graphOutline) },
      { role: 'user', content: userPrompt(sec, pieces[i] ?? '', i + 1, pieces.length) },
    ]
    // 两个分支的参数必须一致：注入的 chat（模型轮换）也是 chatDetailed 同签名，
    // 少传 `json:true` 就不会发 response_format、少传 maxTokens 就从 8192 掉到默认 4096。
    // 实测后果：全章 25 节里大量「编号重复 / 坏 JSON / 缺 index」，长节必然截断——
    // 看起来像 4B 模型能力不行，其实是接线丢了参数。
    const r = opts.chat
      ? await opts.chat(conf, msgs, { json: true, maxTokens })
      : await chatDetailed(conf, msgs, { json: true, maxTokens })
    if (!r.content.trim()) {
      throw new LLMError(
        'LLM_EMPTY',
        `「${sec.path}」第 ${i + 1}/${pieces.length} 块没有返回正文（finish_reason=${r.finish_reason ?? 'null'}` +
          `${r.reasoning?.length ? `，reasoning 用了 ${r.reasoning.length} 字` : ''}）。`,
        { provider: conf.provider, model: conf.model, finish_reason: r.finish_reason },
      )
    }
    if (r.finish_reason === 'length') {
      warnings.push(`第 ${i + 1} 块被截断（finish_reason=length），该块知识点可能不全`)
    }
    nodes.push(...parseSplitJson(r.content, { truncated: r.truncated }))
  }

  // 导读：失败只记 warning，不拖垮整节（容器正文会退化成「本节包含：…」）。
  // 容器节正文为空但有子节时也要生成——否则父节点变成目录，违反层次规范。
  let guide: string | undefined
  if (sec.body.trim() || (sec.children?.length ?? 0) > 0) {
    try {
      guide = await extractSectionGuide(sec, { ...opts, cfg: conf })
    } catch (e) {
      warnings.push(`导读生成失败（容器正文退化为子节点清单）：${(e as Error).message.slice(0, 200)}`)
    }
  }

  // 结构整形：折叠「本节主题的同义重述」那种包装层，并把平铺过头的兄弟分好组。
  // 放在导读之后——模型要拿导读判断「折叠掉的内容是不是已经被导读覆盖」。
  // 失败只降级：结构不理想可以下一轮再调，知识点丢了要回 PDF 重跑。
  let shaped = dedupeSplitNodes(nodes.map(normalizeNode))
  let shapeInfo: SectionKnowledge['shape']
  if (opts.shape !== false && shaped.length > 0) {
    try {
      const s = await shapeSectionTree(
        { title: sec.title, path: sec.path, ...(guide ? { guide } : {}) },
        shaped,
        { ...(opts.cfg ? { cfg: opts.cfg } : {}), ...(opts.chat ? { chat: opts.chat } : {}) },
      )
      shaped = s.nodes
      guide = withContainerNote(guide, s.note)
      for (const w of s.warnings) warnings.push(w)
      shapeInfo = { collapsed: s.collapsed, groups: s.groups, skipped: s.skipped }
    } catch (e) {
      warnings.push(`结构整形失败（保留原层级）：${(e as Error).message.slice(0, 200)}`)
    }
  }

  // 配图补回（放在结构整形之后）：模型即使忘了照抄 prompt 第 7 条、把 ![]() 当噪音删掉，
  // 这里也按原文图号/图注把引用补回节点正文。整形可能重组节点，所以必须在它之后补。
  // 纯本地计算、不额外调用 LLM；找不到归属的记 warning 让人复核。
  const figRepair = repairKnowledgeFigures(shaped, sec.body)
  if (figRepair.repaired > 0) {
    warnings.push(`本节 ${figRepair.total} 张配图中 ${figRepair.repaired} 张在抽取时丢失，已按图号/图注补回节点正文`)
  }
  for (const p of figRepair.problems) warnings.push(p)

  return {
    section: sec,
    nodes: shaped,
    ...(guide ? { guide } : {}),
    chunks: pieces.length,
    ms: Date.now() - t0,
    warnings,
    ...(shapeInfo ? { shape: shapeInfo } : {}),
  }
}

/**
 * 折叠包装层时，把它承载的实质内容接进容器正文。
 *
 * 为什么不是「丢掉那一层的 content」：1.1.3 的包装层是一张「功能 / 解决的问题 / 典型机制」
 * 对照表，导读里没有；丢掉就是静默少内容。接在导读后面而不是替换导读，是因为导读回答
 * 「为什么需要它」，两者不能互相顶替。
 */
export function withContainerNote(guide: string | undefined, note: string): string | undefined {
  const n = (note ?? '').trim()
  if (!n) return guide
  const g = (guide ?? '').trim()
  return g ? `${g}\n\n${n}` : n
}

/** 归一：title/content 去空白；非法 knowledge_type 留给落库层处理。 */
function normalizeNode(n: SplitNode): SplitNode {
  return {
    title: (n.title ?? '').trim(),
    content: (n.content ?? '').trim(),
    parent_hint: n.parent_hint ?? null,
    knowledge_type: (n.knowledge_type ?? 'fact') as KnowledgeType,
    children: (n.children ?? []).map(normalizeNode),
  }
}

/**
 * 同一层里同名节点合并。
 *
 * 为什么需要：一节超过 `MAX_SECTION_CHARS` 会被切成多块**分别调用**，相邻两块常常
 * 都覆盖到同一个主题（实测 1.2.3 OSI/TCP/IP 4986 字切两块，两块各产出一个
 * 「OSI参考模型（OSI Reference Model）」，标题和正文都一模一样）。
 * 落库时它们是同父下的两个兄弟，树上就直接显示两条重复。
 *
 * 合并规则：正文取**更长**的那份（与 `relateContent` 的「不缩水」口径一致），
 * 子节点递归合并——不能简单丢掉后者，它可能带着前者没有的子节点。
 */
export function dedupeSplitNodes(nodes: SplitNode[]): SplitNode[] {
  const byKey = new Map<string, SplitNode>()
  const out: SplitNode[] = []
  for (const raw of nodes) {
    const n = { ...raw, children: dedupeSplitNodes(raw.children ?? []) }
    const key = titleKey(n.title)
    const hit = byKey.get(key)
    if (!hit) {
      byKey.set(key, n)
      out.push(n)
      continue
    }
    if (n.content.length > hit.content.length) hit.content = n.content
    hit.children = dedupeSplitNodes([...(hit.children ?? []), ...(n.children ?? [])])
  }
  return out
}

export interface OutlineKnowledgeResult {
  sections: SectionKnowledge[]
  /** 抽取失败的节（错误信息原样带出，不吞） */
  failures: Array<{ path: string; code: string; message: string }>
  total_nodes: number
}

/**
 * 批量抽取（串行）。单节失败不中断整批，但一定出现在 `failures` 里。
 *
 * 串行是有意的：并行会让 LLM 限流错误混进「内容为空」，难定位。
 */
export async function extractOutlineKnowledge(
  sections: FlatSection[],
  opts: ExtractKnowledgeOptions & { onProgress?: (done: number, total: number, sec: FlatSection) => void } = {},
): Promise<OutlineKnowledgeResult> {
  const done: SectionKnowledge[] = []
  const failures: OutlineKnowledgeResult['failures'] = []
  let i = 0
  for (const sec of sections) {
    i++
    try {
      const r = await extractSectionKnowledge(sec, opts)
      done.push(r)
      opts.onProgress?.(i, sections.length, sec)
    } catch (e) {
      const err = e as LLMError
      failures.push({
        path: sec.path,
        code: err.code ?? 'EXTRACT_FAILED',
        message: err.message,
      })
      opts.onProgress?.(i, sections.length, sec)
    }
  }
  return {
    sections: done,
    failures,
    total_nodes: done.reduce((n, s) => n + countNodes(s.nodes), 0),
  }
}

function countNodes(nodes: SplitNode[]): number {
  let n = 0
  for (const node of nodes) {
    n++
    if (node.children?.length) n += countNodes(node.children)
  }
  return n
}
