// 草稿节点定位 + 落库 + 回滚（R49）测试。
//
// 三块最容易被写坏：
//   ① 正文合成：replace 也必须挡「缩水」（库里 800 字被 200 字覆盖就找不回来了）；
//   ② 批次回滚：新建的要软删、改过的要还原，顺序必须反着来；
//   ③ 定位校验：模型编的 id、模型选了自己当父节点，都必须被代码挡掉。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type DB } from '../../packages/core/src/db/connection.js'
import type { LLMConfig } from '../../packages/core/src/llm/client.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { DraftRepository } from '../../packages/core/src/repositories/draft-repo.js'
import { DraftNodeRepository } from '../../packages/core/src/repositories/draft-node-repo.js'
import { ApplyBatchRepository } from '../../packages/core/src/repositories/apply-batch-repo.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { DraftLocateService, mergeContent, splitByLength, type LocateHit } from '../../packages/core/src/services/draft-locate-service.js'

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

const FAKE_CFG = { model: 'fake', apiKey: 'x', baseUrl: 'http://x' } as unknown as LLMConfig

/** 假的 chat：按队列返回预设 JSON。 */
function scriptedChat(replies: string[]): typeof import('../../packages/core/src/llm/client.js').chatDetailed {
  let i = 0
  return (async () => {
    const content = replies[Math.min(i++, replies.length - 1)] ?? '{}'
    return { content, finish_reason: 'stop' } as never
  }) as never
}

function hit(id: string, title: string): LocateHit {
  return { knowledge_id: id, title }
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-draft-locate-'))
  const db: DB = openDatabase(join(dir, 't.db'))
  const kn = new KnowledgeRepository(db)
  const svc = new KnowledgeService(db)
  const drafts = new DraftRepository(db)
  const nodes = new DraftNodeRepository(db)
  const batches = new ApplyBatchRepository(db)
  const locate = new DraftLocateService(db)

  const root = svc.create({ title: '根', content: '根节点正文', knowledge_type: 'fact', source: 'manual' })

  // ---------------- §1 正文合成 ----------------
  console.log('§1 mergeContent：四种策略')
  eq('1-1 skip 一字不动', mergeContent('旧正文', '新正文', 'skip'), '旧正文')
  eq('1-2 append 追加', mergeContent('旧正文', '补充', 'append'), '旧正文\n\n补充')
  eq('1-3 append 已包含不重复贴', mergeContent('旧正文\n补充', '补充', 'append'), '旧正文\n补充')
  eq('1-4 append 旧为空直接用新的', mergeContent('', '补充', 'append'), '补充')
  eq(
    '1-5 replace 新版不足一半时保留旧的（防缩水）',
    mergeContent('一'.repeat(100), '二'.repeat(20), 'replace'),
    '一'.repeat(100),
  )
  eq('1-6 replace 正常覆盖', mergeContent('旧的', '新的正文更长一些', 'replace'), '新的正文更长一些')
  eq('1-7 新内容为空一律保留旧的', mergeContent('旧正文', '   ', 'replace'), '旧正文')

  // ---------------- §2 定位校验 ----------------
  console.log('§2 locate：模型给的 id 一律要校验')
  const d1 = drafts.create({ content: '测试材料', title: '定位' })
  nodes.createMany(d1.draft_id, [
    { title: '内部碎片', content: '按固定大小切分产生的碎片' },
    { title: '外部碎片', content: '段与段之间的空闲区' },
  ])
  const existingA = svc.create({ title: '分页式管理', content: '按固定大小切页', parent_id: root.knowledge_id, knowledge_type: 'fact', source: 'manual' })
  const hits = [hit(existingA.knowledge_id, '分页式管理')]

  // 模型返回一个**库里不存在**的 id → 必须降级成 create，不能凭空指向
  await locate.locate(d1.draft_id, {
    chat: scriptedChat(['{"items":[{"index":1,"action":"skip","target_id":"kn_not_exist","reason":"瞎编"}]}']),
    cfg: FAKE_CFG,
    search: async () => hits,
    neighborhood: () => [],
  })
  let after = nodes.findByDraft(d1.draft_id)
  eq('2-1 编造的 id 被判 create', after[0]?.action, 'create')
  eq('2-2 编造的 id 被清空', after[0]?.target_id, null)
  check(
    '2-3 降级要留痕（否则「说已覆盖却 create」分不清是谁的锅）',
    (after[0]?.reason ?? '').includes('不在候选清单'),
    after[0]?.reason,
  )

  // 模型正常返回 skip + 真实 id
  const d2 = drafts.create({ content: '测试材料2', title: '定位2' })
  nodes.createMany(d2.draft_id, [{ title: '分页式管理', content: '按固定大小切页，末页不满产生内部碎片' }])
  await locate.locate(d2.draft_id, {
    chat: scriptedChat([`{"items":[{"index":1,"action":"skip","target_id":"${existingA.knowledge_id}","reason":"已覆盖"}]}`]),
    cfg: FAKE_CFG,
    search: async () => hits,
    neighborhood: () => [],
  })
  after = nodes.findByDraft(d2.draft_id)
  eq('2-4 skip 保留目标 id', after[0]?.action, 'skip')
  eq('2-5 命中真实节点', after[0]?.target_id, existingA.knowledge_id)

  // 父节点不存在 → parent_id 必须清空（否则落库挂到空虚 id）
  const d3 = drafts.create({ content: '测试材料3', title: '定位3' })
  nodes.createMany(d3.draft_id, [{ title: '页面置换', content: '缺页时换出一页' }])
  await locate.locate(d3.draft_id, {
    chat: scriptedChat(['{"items":[{"index":1,"action":"create","parent_id":"kn_ghost","reason":"新建"}]}']),
    cfg: FAKE_CFG,
    search: async () => [],
    neighborhood: () => [],
  })
  after = nodes.findByDraft(d3.draft_id)
  eq('2-6 不存在的父节点被清空', after[0]?.parent_id, null)

  // 证据要落下来（否则事后看不出「它当时看到了什么」）
  check(
    '2-7 检索证据被记录',
    Array.isArray(after[0]?.evidence.hits) && after[0]!.evidence.hits!.length === 0,
    after[0]?.evidence,
  )

  // ---------------- §3 落库 ----------------
  console.log('§3 apply：新建 / 更新 / 幂等占用')
  const d4 = drafts.create({ content: '落库材料', title: '落库' })
  const [nNew, nUpd, nUpd2] = nodes.createMany(d4.draft_id, [
    { title: '段页式管理', content: '先分段再分页，仍有内部碎片' },
    { title: '分页式管理', content: '按固定大小切页，末页不满产生内部碎片。' },
    { title: '分页式管理（补充）', content: '另一条也指向同一节点' },
  ])
  const countAll = (): number =>
    (db.prepare('SELECT COUNT(*) AS n FROM knowledge WHERE deleted_at IS NULL').get() as { n: number }).n
  const beforeCount = countAll()
  nodes.update(nNew!.node_id, { action: 'create', parent_id: root.knowledge_id, status: 'located' })
  nodes.update(nUpd!.node_id, { action: 'update', target_id: existingA.knowledge_id, content_policy: 'replace', status: 'located' })
  nodes.update(nUpd2!.node_id, { action: 'update', target_id: existingA.knowledge_id, content_policy: 'replace', status: 'located' })

  const dry = locate.apply(d4.draft_id, { dryRun: true })
  eq('3-1 dry-run 不写库', countAll(), beforeCount)
  eq('3-2 dry-run 也报 1 新建', dry.created.length, 1)

  const r = locate.apply(d4.draft_id, {})
  eq('3-3 新建 1 个', r.created.length, 1)
  eq('3-4 更新 1 个（第二条抢同一节点被拒）', r.updated.length, 1)
  const newK = kn.findById(r.created[0]!)
  eq('3-5 新节点挂到了指定父节点', newK?.parent_id, root.knowledge_id)
  eq('3-6 更新后正文', kn.findById(existingA.knowledge_id)?.content, '按固定大小切页，末页不满产生内部碎片。')
  const items = batches.findItems(r.batch.batch_id)
  eq('3-7 批次明细 2 条', items.length, 2)
  check(
    '3-8 update 明细带旧正文快照',
    items.some((i) => i.action === 'update' && i.before.content === '按固定大小切页'),
    items.map((i) => ({ a: i.action, b: i.before.content })),
  )
  eq('3-9 第二条抢同一节点的被标 rejected', nodes.findById(nUpd2!.node_id)?.status, 'rejected')

  // ---------------- §4 回滚 ----------------
  console.log('§4 rollback：整批逆序撤销')
  const rb = locate.rollback(r.batch.batch_id, {})
  eq('4-1 新建的被软删', kn.findById(r.created[0]!), null)
  eq('4-2 改过的正文还原', kn.findById(existingA.knowledge_id)?.content, '按固定大小切页')
  eq('4-3 撤销清单对得上', rb.deleted.length + rb.restored.length, 2)
  check('4-4 批次标记已回滚', typeof rb.batch?.rolled_back_at === 'string', rb.batch)
  let threw = ''
  try {
    locate.rollback(r.batch.batch_id, {})
  } catch (e) {
    threw = (e as Error).message
  }
  check('4-5 重复回滚要报错', threw.includes('已'), threw)

  // 回滚后父节点仍在（不能把根也带走）
  check('4-6 父节点未被误删', kn.findById(root.knowledge_id) !== null)

  // ---------------- §5 拆分 ----------------
  console.log('§5 splitByLength + extract：分块与跨块去重')
  eq('5-1 短文本不切', splitByLength('一段话', 800), ['一段话'])
  eq('5-2 空文本返回空', splitByLength('   ', 800), [])
  const long = Array.from({ length: 20 }, (_, i) => `第${i}段。${'内容'.repeat(40)}`).join('\n\n')
  const chunks = splitByLength(long, 800)
  check('5-3 切成多块', chunks.length > 1, chunks.length)
  check('5-4 每块不超上限', chunks.every((c) => c.length <= 800), chunks.map((c) => c.length))
  check('5-5 合起来不丢字', chunks.join('').replace(/\s/g, '') === long.replace(/\s/g, ''))
  const oneParagraph = '句子。'.repeat(400)
  const hard = splitByLength(oneParagraph, 800)
  check('5-6 单段超长也会切', hard.every((c) => c.length <= 800), hard.map((c) => c.length))

  // 两块返回同一知识点（换了说法）→ 合并成一条，留更长的正文
  const d5 = drafts.create({ content: `${'甲'.repeat(900)}\n\n${'乙'.repeat(900)}`, title: '拆分' })
  let call = 0
  await locate.extract(d5.draft_id, {
    chat: (async () => {
      call++
      const body =
        call === 1
          ? '{"items":[{"title":"分页式","content":"短"}]}'
          : '{"items":[{"title":"分页式（Page）","content":"更长更完整的正文"}]}'
      return { content: body }
    }) as never,
    cfg: FAKE_CFG,
    chunkSize: 800,
  })
  const merged = nodes.findByDraft(d5.draft_id)
  eq('5-7 跨块同标题合并成一条', merged.length, 1)
  eq('5-8 保留更长的那份正文', merged[0]?.content, '更长更完整的正文')

  db.close()
  rmSync(dir, { recursive: true, force: true })

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
