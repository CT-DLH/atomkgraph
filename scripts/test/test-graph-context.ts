// L2 图谱上下文包（P0）的纯逻辑测试。
//
// 钉住四件事：
//   1. 一次读树得到的骨架稳定、编号短、只含真实节点；
//   2. planned 节点即时可见，但绝不冒充真实 id；
//   3. 落库后 alias 不变、id 回填，父指针与 children 一起换；
//   4. 对外视图与旧的 collectExistingNodes / collectSubtree 等价——共享不能改变判决输入。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import {
  GraphContext,
  graphOutlineHash,
} from '../../packages/core/src/ingest/graph-context.js'
import { collectExistingNodes } from '../../packages/core/src/ingest/unified.js'
import { collectSubtree } from '../../packages/core/src/ingest/semantic-match.js'
import { sectionCacheKey, sectionSystemPrompt } from '../../packages/core/src/ingest/extract-knowledge.js'
import { planUnifiedIngest } from '../../packages/core/src/ingest/unified.js'
import type { ParsedDocument } from '../../packages/core/src/ingest/parse.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'
import type { FlatSection } from '../../packages/core/src/ingest/outline.js'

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

function fixture(): { db: DB; cleanup: () => void; root: string; chapter: string; leaf: string } {
  const dir = mkdtempSync(join(tmpdir(), 'akg-ctx-'))
  const db = openDatabase(join(dir, 'k.db'))
  const svc = new KnowledgeService(db)
  const root = svc.create({ title: '计算机网络', content: '书级容器' }).knowledge_id
  const chapter = svc.create({ title: '第3章 数据链路层', parent_id: root, content: '' }).knowledge_id
  const leaf = svc.create({ title: '封装成帧', parent_id: chapter, content: '把网络层交下来的数据加首部尾部。' }).knowledge_id
  svc.create({ title: '透明传输', parent_id: chapter, content: '不管传什么字节都能传。' })
  const other = svc.create({ title: '第4章 网络层', parent_id: root, content: '' }).knowledge_id
  svc.create({ title: 'IP 协议', parent_id: other, content: '无连接不可靠。' })
  return { db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) }, root, chapter, leaf }
}

const sec: FlatSection = {
  level: 2, label: '3.1.1', title: '差错控制', kind: 'content',
  page_from: 1, page_to: 1, children: [], path: '3.1.1 差错控制', path_key: '3.1.1 差错控制',
  depth: 2, body: '循环冗余校验 CRC 用生成多项式检测比特差错。',
}

async function main(): Promise<void> {
  const f = fixture()
  try {
    console.log('§1 骨架：一次读树，编号稳定，不含正文')
    const ctx = new GraphContext(f.db, f.root)
    const s1 = ctx.skeleton()
    const s2 = new GraphContext(f.db, f.root).skeleton()
    check('1-1 两次构建骨架一致', s1.text === s2.text, { a: s1.text, b: s2.text })
    check('1-2 骨架不含正文（只给结构，不塞 token）', !s1.text.includes('加首部尾部'))
    check('1-3 容器有子节点数标记', s1.text.includes('[容器 2]'), s1.text)
    check('1-4 挂载点自己也在骨架里', s1.text.startsWith('K1 计算机网络'), s1.text)
    check('1-5 骨架未超预算', s1.ok, { chars: s1.chars })
    check('1-6 hash 随骨架变', graphOutlineHash(s1.text) !== graphOutlineHash(`${s1.text}\nN1 X`))

    console.log('§2 planned 节点：即时可见，但不冒充真实 id')
    check('2-1 幻觉编号解析不到', ctx.resolve('K999') === undefined && ctx.resolve('N999') === undefined)
    const planned = ctx.addPlanned('K1', '第5章 传输层')
    check('2-2 planned 挂在指定父节点下', planned?.parent === f.root, planned)
    check('2-3 planned id 不是 kn_', !!planned?.id.startsWith('planned_'), planned)
    check('2-4 planned 在骨架里标出来', ctx.skeleton().text.includes('[本次新建]'))
    check('2-5 不存在的父节点返回 undefined', ctx.addPlanned('K999', '幽灵节点') === undefined)
    ctx.addPlanned('K2', '新增子节')
    check('2-6 变更日志留痕', ctx.changeLog().some((c) => c.includes('第5章 传输层')))

    console.log('§3 对外视图与旧实现等价')
    const oldExisting = collectExistingNodes(f.db, f.root, ['第3章 数据链路层'])
    const newExisting = ctx.existingNodes(['第3章 数据链路层'])
    eq('3-1 existingNodes 与旧实现等价', newExisting, oldExisting)
    const oldTree = collectSubtree(f.db, f.chapter)
    const newTree = ctx.subtreeUnder(f.chapter)
    eq('3-2 subtreeUnder 与旧实现等价', newTree, oldTree)
    check('3-3 语义候选池不含 planned', !newTree.some((n) => n.title === '第5章 传输层'))
    const outline = ctx.outlineTree(f.chapter)
    check('3-4 挂载树不含 planned（否则会挂到不存在的 id）',
      !outline.nodes.some((n) => n.title === '新增子节' || n.title === '第5章 传输层'))
    check('3-5 挂载树编号从 K1 起', outline.nodes[0]?.alias === 'K1', outline.nodes[0])

    console.log('§4 快照与 id 回填')
    const snap = ctx.snapshot()
    const restored = GraphContext.fromSnapshot(snap)
    eq('4-1 快照往返骨架一致', restored.skeleton().text, ctx.skeleton().text)
    const realId = 'kn_newchapter0001'
    const n = restored.applyIdMap(new Map([['N1', realId]]))
    check('4-2 回填一条', n === 1, n)
    check('4-3 alias 不变（模型引用继续有效）', restored.resolve('N1')?.id === realId)
    check('4-4 真实 id 也能解析', restored.resolve(realId)?.alias === 'N1')
    check('4-5 回填后 N1 不再标成 planned', !restored.skeleton().text.includes('N1 第5章 传输层 [本次新建]'))
    check('4-6 已实化的节点进语义候选池',
      restored.subtreeUnder(restored.rootId).some((x) => x.knowledge_id === realId))

    console.log('§5 抽取 prompt 与缓存 key')
    const k1 = sectionCacheKey(sec)
    const k2 = sectionCacheKey(sec, { graphHash: graphOutlineHash(s1.text) })
    check('5-1 上下文 hash 改变缓存 key', k1 !== k2)
    check('5-2 同一骨架 hash 得同一 key', k2 === sectionCacheKey(sec, { graphHash: graphOutlineHash(s1.text) }))
    const prompt = sectionSystemPrompt(sec, s1.text)
    check('5-3 prompt 注入图谱现状', prompt.includes('【图谱现状') && prompt.includes('封装成帧'))
    check('5-4 prompt 明确禁止照抄树结构', prompt.includes('不要照抄上面这棵树'))
    check('5-5 不传骨架时 prompt 与旧版一致', !sectionSystemPrompt(sec).includes('【图谱现状'))

    console.log('§6 端到端计划：抽取时真的带上了上下文，且 planned 节点进快照')
    {
      const svc = new KnowledgeService(f.db)
      const bookRoot = svc.create({ title: '教材根', content: '' }).knowledge_id
      const md = [
        '<!-- page 1 -->',
        '第1章 导论',
        '1.1 交换方式',
        '计算机网络把分布在不同地点的计算机连起来实现资源共享。',
        '1.1.1 电路交换与分组交换',
        '电路交换先建立专用通路再传数据；分组交换把报文切成分组逐 hop 转发。',
      ].join('\n')
      const doc: ParsedDocument = {
        title: 'fixture', file_path: '', markdown: md,
        pages: [{ page: 1, text: md, char_count: md.length, images: 0, source: 'ocr' }],
        scan_pages: [], warnings: [], content_hash: 'fixture-ctx',
      }
      let sawOutline = false
      const fake: ChatFn = async (_cfg, messages) => {
        const sys = String(messages.find((m) => m.role === 'system')?.content ?? '')
        if (sys.includes('【图谱现状')) sawOutline = true
        return {
          content: JSON.stringify({
            children: [{ title: '分组转发机制', content: '把报文切成组逐跳转发。', knowledge_type: 'fact' }],
          }),
          finish_reason: 'stop', truncated: false,
        }
      }
      const plan = await planUnifiedIngest(doc, {
        db: f.db, parentId: bookRoot, sourceName: 'fixture', maxLevel: 3,
        chat: fake, shape: false, align: false, semantic: false, reconcile: false,
        skipQuestions: true, containerGuides: false,
      })
      check('6-1 抽取 system prompt 收到图谱骨架', sawOutline)
      check('6-2 计划带上下文快照', !!plan.graph_context, { keys: Object.keys(plan) })
      const planned = plan.graph_context?.nodes.filter((n) => n.state === 'planned') ?? []
      check('6-3 快照里有 planned 节点（材料大纲 + 抽出结果）', planned.length >= 2, planned.map((p) => p.title))
      check('6-4 planned 节点都带可解析父节点',
        planned.every((p) => plan.graph_context?.nodes.some((n) => n.id === p.parent)),
        planned.map((p) => ({ alias: p.alias, parent: p.parent })))
    }

    console.log(`\n通过 ${pass} / 失败 ${fail}`)
    if (fail > 0) process.exitCode = 1
  } finally {
    f.cleanup()
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
