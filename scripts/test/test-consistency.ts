// R51：link 关联边 + 建完回改旧节点指代（consistency）测试。
//
// 三块最容易写坏：
//   ① link 曾经「只记账不执行」——报告看着像处理过，库里其实什么都没有；
//   ② consistency 的模型提议必须按代码不变量校验（逐字命中、只出现一次、不删句子）；
//   ③ 默认必须是只报告，动了库就无法撤回。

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
import { DraftLocateService } from '../../packages/core/src/services/draft-locate-service.js'
import {
  countOccurrences,
  findMentions,
  titleVariants,
  validatePatch,
  type MentionCandidate,
} from '../../packages/core/src/ingest/consistency.js'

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
function scriptedChat(replies: string[]): never {
  let i = 0
  return (async () => ({
    content: replies[Math.min(i++, replies.length - 1)] ?? '{}',
    finish_reason: 'stop',
  })) as never
}

const TITLE = '非连续分配管理方式（分页/分段/段页式）'
const CORE = '非连续分配管理方式'
const SENTENCE = `与非连续分配管理方式（分页/分段/段页式）相对。`
const OLD_CONTENT = `连续分配把一个作业装入一段连续内存区。${SENTENCE}碎片是这里的核心问题。`

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'akg-consistency-'))
  const db: DB = openDatabase(join(dir, 't.db'))
  const kn = new KnowledgeRepository(db)
  const svc = new KnowledgeService(db)
  const drafts = new DraftRepository(db)
  const nodes = new DraftNodeRepository(db)
  const batches = new ApplyBatchRepository(db)
  const locate = new DraftLocateService(db)

  const root = svc.create({ title: '根', content: '根节点正文', knowledge_type: 'fact', source: 'manual' })

  // ---------------- §1 找指代（纯函数） ----------------
  console.log('§1 findMentions：在旧正文里找提到新节点的地方')
  const rows: MentionCandidate[] = [
    { knowledge_id: 'kn_new', title: TITLE, content: '新节点自己的正文，当然会提到自己的名字。', parent_id: null },
    { knowledge_id: 'kn_old', title: '连续分配管理方式', content: OLD_CONTENT, parent_id: 'kn_root' },
    { knowledge_id: 'kn_other', title: '虚拟内存', content: '虚拟内存让进程看到比物理内存更大的地址空间。', parent_id: 'kn_root' },
  ]
  const hits = findMentions(rows, { knowledge_id: 'kn_new', title: TITLE })
  // 片段召回会把同一处的长说法和短说法都算进来（由 maxPerRow 封顶），
  // 真正要保证的是「那个提到它的句子一定被找到」
  eq('1-1 命中新节点标题所在的句子', hits.filter((h) => h.sentence === SENTENCE).length, 1)
  eq('1-2 命中的是那个提到它的旧节点', hits[0]?.knowledge_id, 'kn_old')
  eq('1-3 不把新节点自己算进去', hits.some((h) => h.knowledge_id === 'kn_new'), false)
  eq('1-4 给出了完整句子（作为改动边界）', hits[0]?.sentence, SENTENCE)
  eq('1-5 没提到的不算', hits.some((h) => h.knowledge_id === 'kn_other'), false)

  const multi: MentionCandidate[] = [
    {
      knowledge_id: 'kn_m',
      title: '某节点',
      content: `${CORE}是一种分配方式。另一段里又提到${CORE}的优缺点。`,
      parent_id: null,
    },
  ]
  eq('1-6 同一节点多处提到都列出', findMentions(multi, { knowledge_id: 'x', title: TITLE }).length, 2)
  eq(
    '1-7 maxPerRow 限制每节点命中数',
    findMentions(multi, { knowledge_id: 'x', title: TITLE }, { maxPerRow: 1 }).length,
    1,
  )

  // PDF 抽出来的正文里会有字间空格，逐字匹配会全部漏掉
  const spaced: MentionCandidate[] = [
    { knowledge_id: 'kn_s', title: '谁', content: '物 理 层的主要任务是透明地传输比特流。', parent_id: null },
  ]
  const sh = findMentions(spaced, { knowledge_id: 'x', title: '物理层' })
  eq('1-8 跨字间空格也能命中', sh.length, 1)
  eq('1-9 命中的是原文里的写法', sh[0]?.matched, '物 理 层')

  const excluded = findMentions(rows, { knowledge_id: 'kn_new', title: TITLE }, { exclude: new Set(['kn_old']) })
  eq('1-10 同批新建的节点被排除', excluded.length, 0)
  eq('1-11 标题变体含全名与剥括注的核心名', titleVariants(TITLE).length, 2)

  // 关键召回场景：旧正文只用了短说法，新节点的标题却更长
  // （人工例子：旧文写「非连续分配」，新节点叫「非连续分配管理方式」）
  const partial: MentionCandidate[] = [
    {
      knowledge_id: 'kn_p',
      title: '以太网速览',
      content: '以太网规定了最小帧长，计算公式是争用期乘以数据发送速率。',
      parent_id: null,
    },
  ]
  eq('1-12 标题更长也能召回（前缀）', findMentions(partial, { knowledge_id: 'x', title: '争用期的定义与时序基准' }).length, 1)
  check(
    '1-13 标题更长也能召回（中间片段）',
    findMentions(partial, { knowledge_id: 'x', title: '以太网最小帧长的确定' }).length >= 1,
  )
  const shared = findMentions(
    [{ knowledge_id: 'kn_q', title: '连续分配', content: '采用连续分配方式装入内存，与非连续分配（分页/分段）相对。', parent_id: null }],
    { knowledge_id: 'x', title: TITLE },
  )
  check(
    '1-14 人工例子里的那种「短提法」也召回',
    shared.some((h) => h.sentence.includes('与非连续分配（分页/分段）相对')),
    shared.map((h) => h.matched),
  )
  eq(
    '1-15 片段召回下每节点命中数仍受 maxPerRow 限制',
    findMentions(partial, { knowledge_id: 'x', title: '以太网最小帧长的确定' }, { maxPerRow: 1 }).length,
    1,
  )

  // ---------------- §2 提议校验 ----------------
  console.log('§2 validatePatch：模型提议必须过不变量')
  const good = { old: SENTENCE, next: `${SENTENCE.slice(0, -1)}，见《${TITLE}》。`, new_title: TITLE }
  eq('2-1 合法提议通过', validatePatch(good, rows[1]!, { sentence: SENTENCE, content: OLD_CONTENT }), null)
  eq(
    '2-2 old 不在给出的句子里（改写到范围外）',
    validatePatch({ ...good, old: '全文随便一句' }, rows[1]!, { sentence: SENTENCE, content: OLD_CONTENT }),
    'old 不在本次给出的句子里（模型改写到范围外了）',
  )
  eq(
    '2-3 next 没写到新节点标题',
    validatePatch({ ...good, next: '此处讲的另一种分配方式将在后续章节给出，届时再展开。' }, rows[1]!, {
      sentence: SENTENCE,
      content: OLD_CONTENT,
    }),
    '改后没有指到新节点标题',
  )
  eq(
    '2-4 改后比原文短太多（模型把句子删了）',
    validatePatch({ ...good, next: '见他处。' }, rows[1]!, { sentence: SENTENCE, content: OLD_CONTENT }),
    '改后比原文短太多（模型把句子删了）',
  )
  eq(
    '2-5 改后与原文相同',
    validatePatch({ ...good, next: good.old }, rows[1]!, { sentence: SENTENCE, content: OLD_CONTENT }),
    '改后与原文相同',
  )
  const twice = `连续分配把作业装入连续内存区。${SENTENCE}碎片问题是核心。${SENTENCE}`
  eq(
    '2-6 old 在全文里出现两次不敢替换',
    validatePatch(good, rows[1]!, { sentence: SENTENCE, content: twice }),
    '全文中命中 2 次，不敢批量替换',
  )
  eq('2-7 countOccurrences 计数', countOccurrences(twice, SENTENCE), 2)

  // ---------------- §3 link：建节点 + 建边 ----------------
  console.log('§3 link 动作：真的连上了边')
  const existing = kn.findById(
    svc.create({
      title: '连续分配管理方式',
      content: OLD_CONTENT,
      parent_id: root.knowledge_id,
      knowledge_type: 'fact',
      source: 'manual',
    }).knowledge_id,
  )!

  const dl = drafts.create({ content: 'link 材料', title: 'link' })
  const [nl] = nodes.createMany(dl.draft_id, [{ title: TITLE, content: '分页、分段与段页式的对比。' }])
  nodes.update(nl!.node_id, {
    action: 'link',
    target_id: existing.knowledge_id,
    parent_id: root.knowledge_id,
    status: 'located',
  })
  const lr = locate.apply(dl.draft_id, {})
  eq('3-1 link 也会新建节点', lr.created.length, 1)
  eq('3-2 记了 1 条边', lr.linked, 1)
  const newId = lr.created[0]!
  const relCount = (): number =>
    (
      db
        .prepare('SELECT COUNT(*) AS n FROM relation WHERE source_id = ? AND target_id = ? AND relation_type = ?')
        .get(newId, existing.knowledge_id, 'related') as { n: number }
    ).n
  eq('3-3 库里真有一条 related 边', relCount(), 1)
  check(
    '3-4 明细记了 relation_id（否则回滚拆不掉这条边）',
    typeof (batches.findItems(lr.batch.batch_id)[0]?.after as Record<string, unknown>)?.relation_id === 'string',
    batches.findItems(lr.batch.batch_id)[0]?.after,
  )

  // 重跑同一批：relation 幂等，不该攒重复边
  const dl2 = drafts.create({ content: 'link 材料2', title: 'link2' })
  const [nl2] = nodes.createMany(dl2.draft_id, [{ title: TITLE, content: '同上，重跑用。' }])
  nodes.update(nl2!.node_id, {
    action: 'link',
    target_id: existing.knowledge_id,
    parent_id: root.knowledge_id,
    status: 'located',
  })
  const lr2 = locate.apply(dl2.draft_id, {})
  const newId2 = lr2.created[0]!
  eq(
    '3-5 换一个新节点连同一个目标，仍只有 1 条边（按节点算，不叠加）',
    (
      db
        .prepare('SELECT COUNT(*) AS n FROM relation WHERE target_id = ? AND relation_type = ?')
        .get(existing.knowledge_id, 'related') as { n: number }
    ).n,
    2,
  )

  const lrb = locate.rollback(lr.batch.batch_id, {})
  eq('3-6 回滚把节点软删了', kn.findById(newId), null)
  eq('3-7 回滚把边也拆了', relCount(), 0)
  eq('3-8 目标旧节点不受影响', kn.findById(existing.knowledge_id)?.content, OLD_CONTENT)
  check('3-9 重跑那批留下的边不受波及', ((): boolean => {
    const n = (
      db
        .prepare('SELECT COUNT(*) AS n FROM relation WHERE source_id = ? AND relation_type = ?')
        .get(newId2, 'related') as { n: number }
    ).n
    return n === 1
  })())
  eq('3-10 回滚清单对得上', lrb.deleted.length, 1)

  // ---------------- §4 一致性检查 ----------------
  console.log('§4 consistency：回改旧节点指代')
  const reply = JSON.stringify({
    items: [
      {
        index: 1,
        old: SENTENCE,
        next: `${SENTENCE.slice(0, -1)}，见《${TITLE}》。`,
        reason: '现在这个节点已经存在了，应该指名',
      },
    ],
  })

  const report = await locate.consistency(lr2.batch.batch_id, { chat: scriptedChat([reply]), cfg: FAKE_CFG })
  eq('4-1 扫描到 1 个新节点', report.scanned, 1)
  check('4-2 找到提到它的旧节点', report.mentions >= 1, report.mentions)
  eq('4-3 给出 1 条建议', report.proposals.length, 1)
  eq('4-4 默认不建批次', report.batch, null)
  eq('4-5 默认一个字都不改', kn.findById(existing.knowledge_id)?.content, OLD_CONTENT)
  eq('4-6 建议里带着要改的原句', report.proposals[0]?.old, SENTENCE)

  const badReply = JSON.stringify({
    items: [{ index: 1, old: '连续分配把一个作业装入一段连续内存区。', next: '见《X》。', reason: '改写失败' }],
  })
  const badRun = await locate.consistency(lr2.batch.batch_id, {
    chat: scriptedChat([badReply]),
    cfg: FAKE_CFG,
    apply: true,
  })
  eq('4-7 非法提议进 rejected', badRun.rejected.length, 1)
  eq('4-8 非法提议不写库', badRun.applied, 0)
  eq('4-9 目标正文原封不动', kn.findById(existing.knowledge_id)?.content, OLD_CONTENT)

  const okRun = await locate.consistency(lr2.batch.batch_id, {
    chat: scriptedChat([reply]),
    cfg: FAKE_CFG,
    apply: true,
  })
  const appliedBatchId = okRun.batch?.batch_id ?? ''
  eq('4-10 写入 1 处', okRun.applied, 1)
  const after = kn.findById(existing.knowledge_id)?.content ?? ''
  check('4-11 旧句子已改成指名到新节点', after.includes(`见《${TITLE}》`), after)
  check('4-12 原文信息没被删掉', after.includes('连续分配把一个作业装入一段连续内存区'), after)
  const item = batches.findItems(appliedBatchId)[0]
  eq('4-13 动了什么记进批次明细', item?.action, 'update')
  eq('4-14 明细带改动前快照', item?.before.content, OLD_CONTENT)

  // 幂等：再跑一次，同一句已经改过了，不能再改第二遍
  const secondRun = await locate.consistency(lr2.batch.batch_id, {
    chat: scriptedChat([reply]),
    cfg: FAKE_CFG,
    apply: true,
  })
  eq('4-15 重复核对不会二次改动', secondRun.applied, 0)
  eq('4-16 正文保持第一遍的结果', kn.findById(existing.knowledge_id)?.content, after)

  const rb2 = locate.rollback(appliedBatchId, {})
  eq('4-17 一致性改动也可整批撤销', kn.findById(existing.knowledge_id)?.content, OLD_CONTENT)
  eq('4-18 撤销清单对得上', rb2.restored.length, 1)

  // 批次里没有新建节点时不空转
  const empty = await locate.consistency(appliedBatchId, { chat: scriptedChat([reply]), cfg: FAKE_CFG })
  eq('4-19 没有新建节点的批次直接返回', empty.scanned, 0)
  let threw = ''
  try {
    await locate.consistency('batch_nope', { chat: scriptedChat([reply]), cfg: FAKE_CFG })
  } catch (e) {
    threw = (e as Error).message
  }
  check('4-20 批次不存在要报错（不能静默当成功）', threw.includes('批次不存在'), threw)

  // ---------------- §5 写入时的二次校验 ----------------
  console.log('§5 提议之后正文被改过：不能静默写坏')
  const DUAL = '宽度与长度都是关键参数，关键参数的取值会直接影响吞吐。'
  const dual = svc.create({ title: '吞吐入门', content: DUAL, parent_id: root.knowledge_id, knowledge_type: 'fact', source: 'manual' })
  const d5 = drafts.create({ content: '关键参数材料', title: '关键参数' })
  const [n5] = nodes.createMany(d5.draft_id, [{ title: '关键参数', content: '关键参数指影响吞吐的那几个取值。' }])
  nodes.update(n5!.node_id, { action: 'create', parent_id: root.knowledge_id, status: 'located' })
  const r5 = locate.apply(d5.draft_id, {})
  const dualReply = JSON.stringify({
    items: [
      {
        index: 1,
        old: DUAL,
        next: '宽度是关键参数，其取值会直接影响吞吐（见《关键参数》）。',
        reason: '指到新节点',
      },
      { index: 2, old: '长度', next: '长度（见《关键参数》）', reason: '顺带也指一下' },
    ],
  })
  const r5c = await locate.consistency(r5.batch.batch_id, {
    chat: scriptedChat([dualReply]),
    cfg: FAKE_CFG,
    apply: true,
  })
  eq('5-1 两条提议都过校验', r5c.proposals.length, 2)
  eq('5-2 只写入第一条', r5c.applied, 1)
  eq('5-3 第二条被记下而不是静默丢弃', r5c.writeSkipped.length, 1)
  check(
    '5-4 说明了为什么没写',
    (r5c.writeSkipped[0]?.reason ?? '').includes('old 命中 0 次'),
    r5c.writeSkipped[0]?.reason,
  )
  check(
    '5-5 第一条确实写进去了',
    (kn.findById(dual.knowledge_id)?.content ?? '').includes('见《关键参数》'),
    kn.findById(dual.knowledge_id)?.content,
  )
  check('5-6 没写坏：原文没有只剩半句', !(kn.findById(dual.knowledge_id)?.content ?? '').includes('长度'), kn.findById(dual.knowledge_id)?.content)

  db.close()
  rmSync(dir, { recursive: true, force: true })

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
