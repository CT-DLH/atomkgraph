// 语义对回（semantic-match）+ 合并器执行语义结论的测试。
//
// 不调真模型、不调真 embedding：
//   · embed 用「字符哈希」造确定性向量，同主题文本的重合字多 → 余弦高；
//   · chat 用固定 JSON 替身。
// 三处最容易写坏的地方各有一组断言：
//   ① 向量只召回不判决——阈值过滤与 top-k 的边界；
//   ② 拆分场景（多个新节点判到同一个旧节点）必须转成 part_of，不能让第一个覆盖、其余另建；
//   ③ contains 是「新节点当父、旧节点改挂过来」，落库后旧节点的 parent 必须真的变了，
//      而且它原来的子树要跟着走、正文一个字不动。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import {
  KnowledgeMerger,
  type MergeInputNode,
  type MergePlan,
} from '../../packages/core/src/ingest/knowledge-merge.js'
import {
  cosine,
  recallTopK,
  collectSubtree,
  validateRelations,
  semanticReconcile,
  buildSemanticPrompt,
  titlePrefixMatch,
} from '../../packages/core/src/ingest/semantic-match.js'
import { indexedItems } from '../../packages/core/src/ingest/indexed-json.js'
import { alignTitles, applyAlign } from '../../packages/core/src/ingest/align-titles.js'
import { collectExistingNodes } from '../../packages/core/src/ingest/unified.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'
import { embedTexts } from '../../packages/core/src/llm/embedding.js'

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}
function eq<T>(name: string, actual: T, expected: T): void {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

/** 确定性向量：按字符码累加到 8 维再归一化。重合字越多，余弦越高 */
function vecOf(t: string): number[] {
  const v = new Array<number>(8).fill(0)
  for (const ch of t) {
    const i = ch.charCodeAt(0) % 8
    v[i] = (v[i] ?? 0) + 1
  }
  const n = Math.hypot(...v) || 1
  return v.map((x) => x / n)
}

const fakeEmbed = async (texts: string[]): Promise<number[][]> => texts.map(vecOf)

/** 固定回复的 chat 替身。按调用序号取 replies，用完后重复最后一条 */
function fakeChat(replies: unknown[]): { chat: ChatFn; calls: () => number } {
  let i = 0
  const chat = (async () => {
    const r = replies[Math.min(i, replies.length - 1)]
    i++
    return { content: typeof r === 'string' ? r : JSON.stringify(r), reasoning: '', usage: null }
  }) as unknown as ChatFn
  return { chat, calls: () => i }
}

const CFG = { provider: 'mock' as const, model: 'mock', apiKey: 'x' }

function node(title: string, content: string, children?: MergeInputNode[]): MergeInputNode {
  return { title, content, ...(children ? { children } : {}) }
}

async function main(): Promise<void> {
  // ---------------- §1 向量召回（纯函数） ----------------
  console.log('§1 向量召回：阈值与 top-k 的边界')
  eq('1-1 余弦：同向量为 1', cosine([1, 0], [1, 0]), 1)
  eq('1-2 余弦：正交为 0', cosine([1, 0], [0, 1]), 0)
  eq('1-3 余弦：零向量不炸（返回 0）', cosine([0, 0], [1, 1]), 0)

  const pool = [
    { knowledge_id: 'a', title: 'A', path: 'A', is_container: false, vec: [1, 0, 0] },
    { knowledge_id: 'b', title: 'B', path: 'B', is_container: false, vec: [0.9, 0.1, 0] },
    { knowledge_id: 'c', title: 'C', path: 'C', is_container: false, vec: [0, 1, 0] },
  ]
  const top2 = recallTopK([1, 0, 0], pool, 2, 0.1)
  eq('1-4 取分数最高的两个，按分数降序', top2.map((x) => x.knowledge_id), ['a', 'b'])
  // b 与查询的余弦 ≈ 0.9939：阈值抬到 0.995 就该只剩 a
  eq('1-5 低于阈值的被滤掉', recallTopK([1, 0, 0], pool, 5, 0.995).map((x) => x.knowledge_id), ['a'])
  eq('1-6 阈值过滤后不足 k 个就返回剩下的', recallTopK([1, 0, 0], pool, 5, 0.5).length, 2)

  // ---------------- §2 判决结果校验 ----------------
  console.log('§2 判决结果校验：伪造的 id / 非法关系必须被丢弃')
  const cands = [
    { knowledge_id: 'k1', title: 'K1', path: 'K1', is_container: false, score: 0.7 },
    { knowledge_id: 'k2', title: 'K2', path: 'K2', is_container: false, score: 0.6 },
  ]
  const batch = [{ index: 1, candidates: cands }]
  {
    const v = validateRelations(
      { relations: [{ index: 1, relation: 'same', target: 'k1', reason: 'r' }] },
      batch,
    )
    eq('2-1 合法结论被接受', v.relations.length, 1)
    eq('2-2 target 原样带回', v.relations[0]?.target_ids, ['k1'])
  }
  {
    const v = validateRelations(
      { relations: [{ index: 1, relation: 'same', target: 'kn_fake', reason: 'r' }] },
      batch,
    )
    eq('2-3 target 不在候选里 → 丢弃', v.relations.length, 0)
    check('2-4 并且留下 warning', v.warnings.some((w) => w.includes('不在候选')))
  }
  {
    const v = validateRelations({ relations: [{ index: 9, relation: 'same', target: 'k1' }] }, batch)
    eq('2-5 编号不在本批 → 丢弃', v.relations.length, 0)
  }
  {
    const v = validateRelations({ relations: [{ index: 1, relation: 'maybe', target: 'k1' }] }, batch)
    eq('2-6 非法关系 → 丢弃', v.relations.length, 0)
  }
  {
    const v = validateRelations(
      { relations: [{ index: 1, relation: 'none', reason: '不是一回事' }] },
      batch,
    )
    eq('2-7 none 被接受且 target 为空', v.relations[0]?.target_ids, [])
  }

  // ---------------- §2b 编号写法走形（真实模型踩过的坑） ----------------
  console.log('§2b 编号写法容错：对象映射 / #前缀 / id 别名 / 回抄标题 / 位置兜底')
  {
    // minimax/bolt 实测常把数组写成「以编号为键的对象」
    const v = validateRelations({ relations: { '1': { relation: 'same', target: 'k1', reason: 'r' } } }, batch)
    eq('2b-1 以编号为键的对象 → 接受', v.relations.length, 1)
    eq('2b-2 target 正确带回', v.relations[0]?.target_ids, ['k1'])
  }
  {
    const v = validateRelations({ relations: [{ '#1': { relation: 'same', target: 'k1' } }] }, batch)
    eq('2b-3 数组里再包一层 #编号 → 接受', v.relations.length, 1)
  }
  {
    const v = validateRelations({ relations: [{ id: 1, relation: 'same', target: 'k1' }] }, batch)
    eq('2b-4 id 当编号 → 接受', v.relations.length, 1)
  }
  {
    const v = validateRelations({ relations: [{ index: '#1', relation: 'same', target: 'k1' }] }, batch)
    eq('2b-5 编号写成 "#1" → 解析成 1', v.relations[0]?.index, 1)
  }
  {
    // 单条批次：模型常直接省略编号，位置唯一，按位置认
    const v = validateRelations({ relations: [{ relation: 'same', target: 'k1' }] }, batch)
    eq('2b-6 单条批次缺编号 → 按位置兜底', v.relations.length, 1)
    check('2b-7 并且留 warning 说明是按顺序对齐', v.warnings.some((w) => w.includes('按输出顺序')))
  }
  {
    // 候选 id 很长时模型会回抄标题
    const v = validateRelations({ relations: [{ index: 1, relation: 'same', target: 'K1' }] }, batch)
    eq('2b-8 target 回抄标题 → 解析成候选 id', v.relations[0]?.target_ids, ['k1'])
  }

  // ---------------- §2c 外层包装与字符串序列化 ----------------
  console.log('§2c 列表形状容错：外层多包一层 / 列表是字符串 / 编号→值映射')
  {
    const outer = indexedItems({ result: { relations: [{ index: 1, relation: 'same' }] } }, ['relations'])
    eq('2c-1 外层再包一层 result → 取到列表', outer.length, 1)
    const str = indexedItems({ relations: '[{"index":1,"relation":"same"}]' }, ['relations'])
    eq('2c-2 列表被序列化成字符串 → 也能解', str.length, 1)
    const renameMap = indexedItems({ renames: { '4': '库里的标题' } }, ['renames'], 'title')
    eq('2c-3 编号→标题映射（对齐用 title）', renameMap[0]?.title, '库里的标题')
    const relMap = indexedItems({ relations: { '1': 'same' } }, ['relations'])
    eq('2c-4 编号→关系映射（语义默认 relation）', relMap[0]?.relation, 'same')
  }

  // ---------------- §2d 标题对齐端到端（假模型，不联网） ----------------
  console.log('§2d 标题对齐：模型返回「编号→库里标题」映射也能落到计划')
  {
    const alignNodes = [{ title: '透明传输', content: '数据链路层的透明传输。' }]
    const alignExisting = [
      {
        path: '数据链路层 / 透明传输特性',
        title: '透明传输特性（Transparent Transmission）',
        isContainer: false,
      },
    ]
    // 真实模型踩过的形状：map 而不是数组，值是标题（不是对象）
    const fake = fakeChat([{ renames: { '1': '透明传输特性（Transparent Transmission）' } }])
    const ap = await alignTitles(alignNodes as never, alignExisting as never, { chat: fake.chat, cfg: CFG })
    eq('2d-1 映射形态解析出 1 条', ap.renames.length, 1)
    eq('2d-2 落的是库里原标题', ap.renames[0]?.title, '透明传输特性（Transparent Transmission）')
    const applied = applyAlign(alignNodes as never, ap)
    eq('2d-3 新树标题被改回库里原名', applied.nodes[0]?.title, '透明传输特性（Transparent Transmission）')
  }

  // ---------------- §2e 标题对齐的对照组怎么取 ----------------
  console.log('§2e 对齐对照组：挂载点就是「这一章」时要拿它自己的子树')
  {
    const dirA = mkdtempSync(join(tmpdir(), 'akg-align-'))
    const dbA = openDatabase(join(dirA, 'a.db'))
    try {
      const svcA = new KnowledgeService(dbA)
      const up = svcA.create({ title: '计算机网络', content: '书根' })
      const ch = svcA.create({ title: '数据链路层', content: '章根', parent_id: up.knowledge_id })
      const g1 = svcA.create({ title: '组帧', content: '组帧导读', parent_id: ch.knowledge_id })
      svcA.create({ title: '字符计数法', content: '正文', parent_id: g1.knowledge_id })
      svcA.create({ title: '差错控制', content: '导读', parent_id: ch.knowledge_id })

      // ① 挂载点直接就是章节点（`--parent 数据链路层` + 材料根也叫「数据链路层」）
      const a1 = collectExistingNodes(dbA, ch.knowledge_id, ['数据链路层'])
      check('2e-1 挂载点即本章 → 对照组不是空的', a1.length === 3, `拿到 ${a1.length} 条`)
      check(
        '2e-2 路径不叠成「数据链路层 / 数据链路层」',
        a1.every((n) => !n.path.startsWith('数据链路层 / 数据链路层')),
        a1.map((n) => n.path).join(' | '),
      )
      // ② 挂载点是上一级：同样的子树，前缀多一层书根
      const a2 = collectExistingNodes(dbA, up.knowledge_id, ['数据链路层'])
      eq('2e-3 两种挂载点拿到同一批节点', a2.length, a1.length)
      check(
        '2e-4 第二种前缀是「计算机网络 / 数据链路层 / …」',
        a2.some((n) => n.path === '计算机网络 / 数据链路层 / 组帧'),
        a2.map((n) => n.path).join(' | '),
      )
      // ③ 不相关的章名不该把整棵子树拉进来（否则模型会跨章乱对齐）
      const a3 = collectExistingNodes(dbA, up.knowledge_id, ['传输层'])
      eq('2e-5 本次不处理的章 → 一条都不收', a3.length, 0)
      void g1
    } finally {
      closeDatabase()
      try {
        rmSync(dirA, { recursive: true, force: true })
      } catch {
        /* Windows 上 sqlite 句柄可能还没释放，忽略 */
      }
    }
  }

  // ---------------- §3 prompt：候选与正文都要出现，且标注容器/叶子 ----------------
  {
    const p = buildSemanticPrompt([
      { index: 1, node: node('数据链路', '讲的是链路层里的数据链路概念'), candidates: cands as never },
    ])
    check('3-1 含新节点标题', p.includes('数据链路'))
    check('3-2 含候选 id', p.includes('k1'))
    check('3-3 标注形态', p.includes('叶子'))
  }

  // ---------------- §4 端到端：召回 + 判决 ----------------
  const dir = mkdtempSync(join(tmpdir(), 'akg-sem-'))
  const db: DB = openDatabase(join(dir, 's.db'))
  try {
    const svc = new KnowledgeService(db)
    // 库：数据链路层 / 链路概念（叶子，175 字）
    const root = svc.create({ title: '数据链路层', content: '本章讲链路层的各种机制与协议。' })
    const link = svc.create({
      title: '链路、数据链路与帧的基本概念',
      content: '链路是从一个节点到相邻节点的一段物理线路；数据链路是在物理链路上添加实现通信协议的软硬件后形成的逻辑通道；帧是链路层对等实体间通信的协议数据单元。',
      parent_id: root.knowledge_id,
    })

    console.log('§4 召回：子树收集与容器标记')
    {
      const sub = collectSubtree(db, root.knowledge_id)
      eq('4-1 子树只有那一个叶子', sub.length, 1)
      eq('4-2 叶子不是容器', sub[0]?.is_container, false)
      eq('4-3 路径从挂载点起算', sub[0]?.path, '链路、数据链路与帧的基本概念')
    }

    console.log('§5 拆分场景：多个新节点判到同一个旧节点 → 全部转 part_of')
    {
      const nodes = [
        node('数据链路', '数据链路是在物理链路上添加实现通信协议的软硬件后形成的逻辑通道。'),
        node('帧', '帧是数据链路层对等实体间通信的协议数据单元，发送方封装、接收方提取。'),
      ]
      const { chat } = fakeChat([
        {
          relations: [
            { index: 1, relation: 'same', target: link.knowledge_id, reason: '讲的是同一件事' },
            { index: 2, relation: 'same', target: link.knowledge_id, reason: '帧的定义就在这条里' },
          ],
        },
      ])
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 0.01,
      })
      eq('5-1 两个节点都拿到决策', r.decisions.size, 2)
      const kinds = [...r.decisions.values()].map((d) => d.relation)
      eq('5-2 都改判为 part_of（不能让第一个覆盖、其余另建）', kinds, ['part_of', 'part_of'])
      check('5-3 理由里说明了拆分', [...r.decisions.values()][0]!.reason.includes('拆分'))
    }

    console.log('§5b 拆分计数只算「真·新增」：标题库里已有的不算（否则合集被多包一层）')
    {
      // 「链路、数据链路与帧的基本概念」这个标题在库里存在 → 它会被结构匹配认领，
      // 不该参与「几个新节点判同一知识」的计数。只剩「帧」这一个真·新增时才转 part_of。
      const nodes = [
        node('链路、数据链路与帧的基本概念', '这一节把链路、数据链路与帧三个概念放在一起讲。'),
        node('帧', '帧是数据链路层对等实体间通信的协议数据单元，发送方封装、接收方提取。'),
      ]
      const { chat } = fakeChat([
        {
          relations: [
            { index: 1, relation: 'same', target: link.knowledge_id, reason: '就是它本身' },
            { index: 2, relation: 'same', target: link.knowledge_id, reason: '帧的定义在这条里' },
          ],
        },
      ])
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 0.01,
      })
      const kinds = [...r.decisions.entries()].map(([, d]) => d.relation)
      // 第一条标题库里有 → 不计数，「帧」成了唯一计数项 → 不该触发拆分
      eq('5b-1 只剩一个真·新增时保持 same', kinds.filter((k) => k === 'same').length, 2)
      check('5b-2 没有一条被改写成 part_of', !kinds.includes('part_of'))
    }

    console.log('§5d 父子两代都判到同一个库节点 → 不整层压平')
    {
      // 第 3 章 v4 现场：「局域网」「局域网的基本概念和体系结构」「局域网技术要素与介质访问控制」
      // 三层全被判到「局域网技术」，全转 part_of 后长出
      // 「局域网技术 / 局域网 / 局域网的基本概念…」——同一个名字套了两层。
      const lanTech = svc.create({
        title: '局域网技术',
        content: '局域网技术总述：体系结构、介质访问控制与典型实现。',
        parent_id: root.knowledge_id,
      })
      const nodes = [
        node('局域网', '这一节介绍局域网。', [
          node('局域网的基本概念和体系结构', 'LAN 的分层、拓扑与 IEEE 802 模型。'),
          node('IEEE 802.11 无线局域网', '无线局域网的 CSMA/CA 与帧结构。'),
        ]),
      ]
      const { chat } = fakeChat([
        {
          relations: [
            { index: 1, relation: 'same', target: lanTech.knowledge_id, reason: '都是局域网总述' },
            { index: 2, relation: 'same', target: lanTech.knowledge_id, reason: '也在讲局域网体系结构' },
          ],
        },
      ])
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 0.01,
      })
      const kinds = [...r.decisions.values()].map((d) => d.relation)
      eq('5d-1 父子两代指向同一点时不转 part_of', kinds.filter((k) => k === 'part_of').length, 0)
      eq('5d-2 保持 same，交给合并器按结构/粒度处理', kinds.filter((k) => k === 'same').length, 2)
    }

    console.log('§5c 标题前后缀补召回：向量召不到也能进候选（只判不并）')
    {
      check('5c-0 前后缀判定只认包含，不认同行词', titlePrefixMatch('流量控制', '流量控制与双工模式') && !titlePrefixMatch('差错控制', '差错检测'))
      const flow = svc.create({
        title: '流量控制与双工模式',
        content: '流量控制让发送方不要发得太快；双工模式分半双工与全双工。',
        parent_id: root.knowledge_id,
      })
      const nodes = [node('流量控制', '控制发送方的发送速率，使接收方来得及接收。')]
      let prompt = ''
      const chat = (async (_cfg: unknown, msgs: Array<{ content: string }>) => {
        prompt = msgs[1]?.content ?? ''
        return {
          content: JSON.stringify({
            relations: { '1': { relation: 'same', target: flow.knowledge_id, reason: '同一主题，粒度不同' } },
          }),
          reasoning: '',
          usage: null,
        }
      }) as unknown as ChatFn
      // minScore 1.01：余弦最大为 1，等于强制「向量一个都召不到」，只剩标题补召回
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 1.01,
      })
      check('5c-1 prompt 里出现了「标题相近」的候选', prompt.includes('标题相近'))
      eq('5c-2 补召回能让模型判出 same', r.decisions.get(nodes[0]!.uid!)?.relation, 'same')
      eq('5c-3 target 是前后缀相近的那个节点', r.decisions.get(nodes[0]!.uid!)?.target_ids, [flow.knowledge_id])
    }

    console.log('§6 单个 same：保留 same，交给正文四态裁决')
    {
      const nodes = [node('数据链路的概念', '数据链路是在物理链路上添加协议软硬件后形成的逻辑通道，是逻辑上的通信通路。')]
      const { chat } = fakeChat([
        { relations: [{ index: 1, relation: 'same', target: link.knowledge_id, reason: '同一概念换说法' }] },
      ])
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 0.01,
      })
      eq('6-1 保持 same', r.decisions.get(nodes[0]!.uid!)?.relation, 'same')
      eq('6-2 target 是库里那个节点', r.decisions.get(nodes[0]!.uid!)?.target_ids, [link.knowledge_id])
    }

    console.log('§7 降级：embedding 不可用 → 空结果 + warning，不抛错')
    {
      const nodes = [node('随便', '随便一段正文')]
      let threw = ''
      let r: Awaited<ReturnType<typeof semanticReconcile>> | null = null
      try {
        r = await semanticReconcile(db, root.knowledge_id, nodes, {
          embed: async () => {
            throw new Error('no key')
          },
          chat: fakeChat([{ relations: [] }]).chat,
          cfg: CFG,
        })
      } catch (e) {
        threw = (e as Error).message
      }
      eq('7-0 不该把异常抛给调用方', threw, '')
      eq('7-1 没有决策', r?.decisions.size, 0)
      check('7-2 有 warning 说明跳过', (r?.warnings ?? []).some((w) => w.includes('embedding 调用失败')))
    }

    console.log('§8 模型返回坏 JSON：跳过该批但不抛错')
    {
      const nodes = [node('数据链路', '数据链路是在物理链路上添加协议软硬件后形成的逻辑通道。')]
      const { chat } = fakeChat(['这不是 JSON'])
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 0.01,
      })
      eq('8-1 无决策', r.decisions.size, 0)
      check('8-2 有 warning', r.warnings.some((w) => w.includes('不是合法 JSON')))
    }

    console.log('§8b 模型吐出残句（只有编号没有判决）→ 追问一次再判')
    {
      const nodes = [node('数据链路', '数据链路是在物理链路上添加协议软硬件后形成的逻辑通道。')]
      const { chat, calls } = fakeChat([
        { relations: [99] }, // 实测真实返回：{"relations":[99]}
        { relations: [{ index: 1, relation: 'none', reason: '不是同一知识' }] },
      ])
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 0.01,
      })
      eq('8b-1 残句不算判决，追问了一次', calls(), 2)
      eq('8b-2 追问后仍无命中（none）', r.decisions.size, 0)
      check(
        '8b-3 不再报「没有可解析的 relations」',
        !r.warnings.some((w) => w.includes('没有可解析')),
        r.warnings,
      )
    }

    console.log('§8c 追问后仍是残句 → 只报一次告警，不无限重试')
    {
      const nodes = [node('数据链路', '数据链路是在物理链路上添加协议软硬件后形成的逻辑通道。')]
      const { chat, calls } = fakeChat([{ relations: [99] }])
      const r = await semanticReconcile(db, root.knowledge_id, nodes, {
        embed: fakeEmbed,
        chat,
        cfg: CFG,
        minScore: 0.01,
      })
      eq('8c-1 只问两次就收手', calls(), 2)
      eq('8c-2 无决策', r.decisions.size, 0)
      check('8c-3 仍留痕', r.warnings.some((w) => w.includes('没有可解析')), r.warnings)
    }

    // ---------------- §9 合并器执行语义结论 ----------------
    console.log('§9 合并器执行 same：不再另建副本')
    {
      const nodes = [node('数据链路的概念', '数据链路是在物理链路上添加协议软硬件后形成的逻辑通道，是逻辑上的通信通路。')]
      nodes[0]!.uid = 'u1'
      const plan: MergePlan = new KnowledgeMerger(db).plan(root.knowledge_id, nodes, {
        reportMissing: false,
        semantic: new Map([
          ['u1', { relation: 'same', target_ids: [link.knowledge_id], reason: '同一概念换说法' }],
        ]),
      })
      eq('9-1 没有 create', plan.counts.create, 0)
      eq('9-2 命中了库里节点', plan.items[0]?.knowledge_id, link.knowledge_id)
      check('9-3 理由里带语义说明', (plan.items[0]?.reason ?? '').includes('语义对回'))
    }

    console.log('§10 合并器执行 part_of：新节点挂到库里节点下，库里节点变容器')
    {
      const nodes = [node('帧', '帧是数据链路层对等实体间通信的协议数据单元，发送方封装、接收方提取。')]
      nodes[0]!.uid = 'u2'
      const plan = new KnowledgeMerger(db).plan(root.knowledge_id, nodes, {
        reportMissing: false,
        semantic: new Map([['u2', { relation: 'part_of', target_ids: [link.knowledge_id], reason: '帧是这条的一个子概念' }]]),
      })
      eq('10-1 要新建', plan.counts.create, 1)
      eq('10-2 父是库里那个节点（不是挂载点）', plan.items[0]?.parent_id, link.knowledge_id)
      const res10 = new KnowledgeMerger(db).apply(plan, { dryRun: false })
      eq('10-3 落库后父确实是它', svc.get(res10.ids[0]!)?.parent_id, link.knowledge_id)
      check('10-4 库里节点现在有子节点了', collectSubtree(db, link.knowledge_id).length === 1)
    }

    console.log('§11 合并器执行 contains：旧节点改挂到新节点下，正文不动')
    {
      // 库里：数据链路层 / 链路概念（175 字，下面再挂一个子节点，验证子树跟随）
      const grand = svc.create({
        title: '链路的分类',
        content: '链路分为点对点链路与广播链路两类。',
        parent_id: link.knowledge_id,
      })
      const nodes = [
        node('链路层的基本术语', '链路、数据链路与帧是本层最基础的三个术语，先分清它们再往下学。', [
          node('帧的长度', '帧长等于数据部分加上首部尾部。'),
        ]),
      ]
      nodes[0]!.uid = 'u3'
      const plan = new KnowledgeMerger(db).plan(root.knowledge_id, nodes, {
        reportMissing: false,
        semantic: new Map([
          ['u3', { relation: 'contains', target_ids: [link.knowledge_id], reason: '术语是上位分组' }],
        ]),
      })
      eq('11-1 新节点连同它的子节点都要建', plan.counts.create, 2)
      eq('11-2 另有一次 update 用于改挂旧节点', plan.counts.update, 1)
      const moved = plan.items.find((i) => i.action === 'update')!
      eq('11-3 改挂项的 moved_from 是旧父', moved.moved_from, root.knowledge_id)
      check('11-4 改挂项标记为不写正文', moved.keep_content === true)
      const r = new KnowledgeMerger(db).apply(plan, { dryRun: false })
      eq('11-5 没有 mismatch', r.mismatch, [])
      const after = new KnowledgeService(db)
      // ids 里 create 先于 update，且父先于子 → 第一个就是新建的上位分组
      const hostId = r.ids[0]!
      eq('11-6 旧节点真的挂到了新节点下', after.get(link.knowledge_id)?.parent_id, hostId)
      eq('11-7 旧节点正文一个字没动', after.get(link.knowledge_id)?.content.length, link.content.length)
      eq('11-8 它的子节点跟着走', after.get(grand.knowledge_id)?.parent_id, link.knowledge_id)
    }

    console.log('§13 跨分支的语义 same：只跳过重建，绝不改挂')
    {
      // 库里另有一个分支（模拟 3.4 的「多路访问控制协议 / 两类链路与冲突」）
      const mac = svc.create({
        title: '多路访问控制协议',
        content: 'MAC 协议要解决多个结点共享信道时谁先发送的问题。',
        parent_id: root.knowledge_id,
      })
      const twoLink = svc.create({
        title: '两类链路与冲突',
        content:
          '点对点链路用于拨号接入与交换机到主机；广播链路用于总线以太网、HFC、802.11；广播链路上两个以上结点同时发送会冲突。',
        parent_id: mac.knowledge_id,
      })
      const nodes = [
        node('点对点信道与广播信道', '数据链路层使用的信道有两种：点对点信道一对一，广播信道一对多，两者的介质共享方式不同。'),
      ]
      nodes[0]!.uid = 'u5'
      const plan = new KnowledgeMerger(db).plan(root.knowledge_id, nodes, {
        reportMissing: false,
        semantic: new Map([
          ['u5', { relation: 'same', target_ids: [twoLink.knowledge_id], reason: '讲的是同一件事' }],
        ]),
      })
      eq('13-1 不新建副本', plan.counts.create, 0)
      const it = plan.items[0]!
      eq('13-2 没有改挂标记', it.moved_from, undefined)
      check('13-3 理由里写明不改挂', (it.reason ?? '').includes('不改挂'))
      new KnowledgeMerger(db).apply(plan, { dryRun: false })
      eq('13-4 库里节点仍在原来的父下面', svc.get(twoLink.knowledge_id)?.parent_id, mac.knowledge_id)
      eq('13-5 它的父也没被搬走', svc.get(mac.knowledge_id)?.parent_id, root.knowledge_id)
    }

    console.log('§12 结构匹配优先：同父同名时语义结论不生效')
    {
      const nodes = [node('链路层的基本术语', '换了一份写法。')]
      nodes[0]!.uid = 'u4'
      const plan = new KnowledgeMerger(db).plan(root.knowledge_id, nodes, {
        reportMissing: false,
        semantic: new Map([['u4', { relation: 'part_of', target_ids: [link.knowledge_id], reason: '不该生效' }]]),
      })
      eq('12-1 走的是同名匹配而不是 part_of 改父', plan.counts.create, 0)
      check('12-2 结论里没有语义说明', !(plan.items[0]?.reason ?? '').includes('语义对回'))
    }
    console.log('§15 批量嵌入自动分批（NVIDIA 单次上限 256 条，超了直接 400）')
    {
      const orig = globalThis.fetch
      const sizes: number[] = []
      globalThis.fetch = (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { input: string[] }
        sizes.push(body.input.length)
        if (body.input.length > 256) {
          return { ok: false, status: 400, text: async () => 'input count exceeds maximum allowed batch size' }
        }
        return { ok: true, json: async () => ({ data: body.input.map(() => ({ embedding: [1, 0] })) }) }
      }) as unknown as typeof fetch
      try {
        const vs = await embedTexts(
          { provider: 'nvidia', model: 'm', apiKey: 'k', baseUrl: 'http://x' },
          new Array(300).fill('t'),
          'passage',
        )
        eq('15-1 300 条全部拿到向量', vs.length, 300)
        eq('15-2 拆成 128/128/44 三批', sizes, [128, 128, 44])
        check('15-3 每批都不超上限', sizes.every((n) => n <= 256))
      } finally {
        globalThis.fetch = orig
      }
    }

    console.log('§15b 整批超时 → 二分重试（不是同尺寸再空等一轮）')
    {
      const orig = globalThis.fetch
      const sizes: number[] = []
      const notices: string[] = []
      const timeoutErr = (): Error => {
        const e = new Error('The operation was aborted due to timeout')
        e.name = 'TimeoutError'
        return e
      }
      // 超过 20 条一律「收下不回包」，20 条以内正常返回
      globalThis.fetch = (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { input: string[] }
        sizes.push(body.input.length)
        if (body.input.length > 20) throw timeoutErr()
        return {
          ok: true,
          json: async () => ({ data: body.input.map((t) => ({ embedding: [Number(t.slice(1))] })) }),
        }
      }) as unknown as typeof fetch
      try {
        const texts = Array.from({ length: 40 }, (_, i) => `t${i}`)
        // 用 catch 兜住：整批超时不拆批时这里会抛错，若让它穿出去，进程直接挂掉、
        // 一条 ✗ 都不打印，变异测试就看不出「这条断言真的会红」
        let thrown = ''
        const vs = await embedTexts(
          { provider: 'nvidia', model: 'm', apiKey: 'k', baseUrl: 'http://x' },
          texts,
          'query',
          undefined,
          (m) => notices.push(m),
        ).catch((e: Error) => {
          thrown = e.message
          return [] as number[][]
        })
        check('15b-1 40 条全部拿到向量', vs.length === 40, thrown || `只拿到 ${vs.length} 条`)
        eq('15b-2 先整批 40、再拆成 20+20', sizes, [40, 20, 20])
        eq('15b-3 拆批后顺序与原输入一致', vs.map((v) => v[0]).join(','), texts.map((t) => t.slice(1)).join(','))
        check('15b-4 拆批要留痕', notices.some((m) => m.includes('拆成')), notices.join(' | '))
      } finally {
        globalThis.fetch = orig
      }
    }

    console.log('§15c 拆到最小仍超时 → 抛错（语义层据此降级，不无限拆）')
    {
      const orig = globalThis.fetch
      const sizes: number[] = []
      globalThis.fetch = (async (_url: string, init: { body: string }) => {
        sizes.push((JSON.parse(init.body) as { input: string[] }).input.length)
        const e = new Error('The operation was aborted due to timeout')
        e.name = 'TimeoutError'
        throw e
      }) as unknown as typeof fetch
      try {
        let threw = ''
        try {
          await embedTexts({ provider: 'nvidia', model: 'm', apiKey: 'k', baseUrl: 'http://x' }, ['a', 'b', 'c', 'd', 'e', 'f'])
        } catch (e) {
          threw = (e as Error).message
        }
        check('15c-1 最终抛错而不是空转', threw.length > 0, threw)
        // 6 → 拆成 3+3；左半 3 条（≤4，不再拆）重试一次仍失败就整体抛出，右半不再发请求
        eq('15c-2 拆到 4 条以下不再拆（同尺寸只重试一次）', sizes, [6, 3, 3])
      } finally {
        globalThis.fetch = orig
      }
    }

    console.log('§15d 断网/5xx 这类瞬时故障 → 同尺寸退避重试')
    {
      const orig = globalThis.fetch
      const sizes: number[] = []
      let n = 0
      globalThis.fetch = (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { input: string[] }
        sizes.push(body.input.length)
        if (++n === 1) throw new Error('fetch failed')
        return { ok: true, json: async () => ({ data: body.input.map(() => ({ embedding: [1] })) }) }
      }) as unknown as typeof fetch
      try {
        const vs = await embedTexts({ provider: 'nvidia', model: 'm', apiKey: 'k', baseUrl: 'http://x' }, ['a', 'b'])
        eq('15d-1 重试后拿到结果', vs.length, 2)
        eq('15d-2 按原尺寸重试（不拆批）', sizes, [2, 2])
      } finally {
        globalThis.fetch = orig
      }
    }
  } finally {
    closeDatabase()
    // Windows 上 sqlite 句柄释放有延迟，删不掉就算了（临时目录，不影响断言）
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* EBUSY：留给系统清理 */
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

await main()
