// R22 题目 MCP 工具链 —— HTTP + MCP handler 双层验证（真实 server + 真实 HTTP）。
//
// 背景：题目侧此前只有「创建 + 语义查询 + 业务动作」，缺 CRUD 里最基础的三件：
//   读全字段（detail）、改（update 虽在但读不到原文）、删（delete）。
// 本脚本把补齐后的链路按真实调用路径全部走一遍。
//
// 覆盖：
//   [1] GET /api/questions/:id 详情：全字段 + 关联知识点 + 作答统计
//   [2] 不存在的题目 → 404（不能静默返回 null 让调用方误以为拿到空题）
//   [3] 路由顺序安全性：/api/questions/:id 不得遮蔽 /api/questions/:id/attempts
//   [4] akg_question_detail：与 HTTP 详情一致
//   [5] akg_update_question → akg_question_detail 回读（改解析不留旧值）
//   [6] analyses 整体替换 + 传 [] 退回单一 analysis（PATCH 语义边界）
//   [7] akg_list_questions：全库 / 按知识点 / limit 截断
//   [8] akg_delete_question：软删后 detail 404，且作答历史 / 评论被清干净
//   [9] 删除后 akg_list_questions / 按知识点列表都不再出现该题
//   [10] 版本历史 + 回滚（R22）：改前存快照 / 最近优先 / 回滚落库 / 跨题回滚被拒
//   [11] akg_batch 的 question_* op：$ref 串联 / 逐项结果 / 与单条走同一条写路径
//   [12] 录入格式归一（R23）：题型别名收敛 / 题干里的选项搬进 options / 剥 A. 前缀 /
//        options 与题干不一致时不动 / 非选择题不剥 / PATCH 与 MCP 同一条写路径
//
// 运行：npx tsx apps/mcp/verify-question-api.mjs
//
// 变异测试（改完务必确认脚本会变红）：
//   · 注掉 routes.ts 里 `GET /api/questions/:id` → [1]/[4] 必须红
//   · 注掉 routes 删除分支里的 removeByQuestion / removeByTarget → [8] 必须红
//   · 把 list 的 limit 截断删掉 → [7c] 必须红
//   · 注掉 question-repo.update() 里的 `this.revisions.create(...)` → [10b] 必须红
//   · 把 rollback 的 `rev.question_id !== id` 判断去掉 → [10k] 必须红
//   · 注掉 batch.ts 里 question_update 分支 → [11b]/[11c] 必须红
//   · 给 question-repo.create() 传 `{ extractInline: false }`（关掉内嵌剥离）→
//     [12c]/[12d]/[12f]/[12i]/[12k] 必须红（**实测过**：56/61）

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let failed = 0
function check(cond, msg, detail = '') {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-question-'))
const { createApp } = await import('../server/src/app.js')
const { openDatabase, KnowledgeService, QuestionRepository, CommentService, QuestionAttemptRepository } =
  await import('../../packages/core/src/index.js')

const dbPath = join(tmpDir, 'test.db')
const seed = openDatabase(dbPath)
const ks = new KnowledgeService(seed)
const k = ks.create({ title: '操作系统', knowledge_type: 'mechanism' })

const backend = createApp({ dbPath })
const base = await backend.app.listen({ port: 0, host: '127.0.0.1' })

// MCP 客户端读进程级 AKG_API_BASE——必须在 import client.ts 之前设置。
process.env.AKG_API_BASE = base
const { LEGACY_TOOLS } = await import('./src/server.js')
const callTool = (name, args) => {
  const t = LEGACY_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`未找到工具: ${name}`)
  return t.handler(args ?? {})
}

/**
 * 调工具并把 HTTP 错误吞成 null。
 * 用于「预期可能失败」的断言（如回滚一个不存在的版本）——否则一条失守会抛异常，
 * 把后面几十条断言一起带走，变异测试就看不出到底哪几条真的没被覆盖。
 */
const tryTool = async (name, args) => {
  try {
    return await callTool(name, args)
  } catch {
    return null
  }
}

const req = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try {
    json = await res.json()
  } catch {
    json = null
  }
  return { status: res.status, body: json }
}

try {
  // --- [1] 详情：全字段 ------------------------------------------------------
  const created = await callTool('akg_create_question', {
    content: '进程和线程的主要区别是什么？',
    type: 'single',
    options: ['地址空间', '调度单位', '创建开销'],
    answer: 'A',
    analysis: '线程共享进程的地址空间。',
    analyses: [
      { title: '解法一：从资源角度看', content: '线程共享地址空间。' },
      { title: '解法二：从调度角度看', content: '线程是调度单位。' },
    ],
    summary: '进程与线程的资源/调度差异',
    difficulty: 0.4,
    relate_knowledge_ids: [k.knowledge_id],
    diagnosis_hint: '选 B 说明混淆了「调度单位」与「资源分配单位」',
    pitfall: '注意区分地址空间与调度实体',
    source: 'manual',
    source_detail: '操作系统期末卷 A·第 3 题',
  })
  const qid = created.question_id

  const d1 = await req('GET', `/api/questions/${qid}`)
  check(d1.status === 200, '[1a] GET /api/questions/:id 返回 200', `status=${d1.status}`)
  const b = d1.body ?? {}
  check(
    b.content === '进程和线程的主要区别是什么？' &&
      Array.isArray(b.options) &&
      b.options.length === 3 &&
      b.answer === 'A' &&
      b.difficulty === 0.4,
    '[1b] 题干 / 选项 / 答案 / 难度齐全',
    `diff=${b.difficulty} opts=${b.options?.length}`,
  )
  check(
    Array.isArray(b.analyses) && b.analyses.length === 2 && b.analysis === '线程共享进程的地址空间。',
    '[1c] 多解析与单解析都在（改之前能读到原文）',
    `analyses=${b.analyses?.length}`,
  )
  check(
    Array.isArray(b.relate_knowledge_ids) && b.relate_knowledge_ids.includes(k.knowledge_id),
    '[1d] 关联知识点已回填（question_knowledge 为事实源）',
    JSON.stringify(b.relate_knowledge_ids),
  )
  check(
    b.source === 'manual' && b.source_detail === '操作系统期末卷 A·第 3 题' &&
      typeof b.diagnosis_hint === 'string' && typeof b.pitfall === 'string' && typeof b.summary === 'string',
    '[1e] 来源 / 来源说明 / 错因预判 / 易错点 / 概述齐全',
  )
  check(b.attempt_count === 0 && b.last_attempt_at === null, '[1f] 作答统计字段存在（初始 0 / null）', `n=${b.attempt_count}`)

  // --- [2] 不存在 → 404 ------------------------------------------------------
  const d404 = await req('GET', '/api/questions/q_does_not_exist')
  check(d404.status === 404, '[2] 不存在的题目 → 404（而不是 200 + null）', `status=${d404.status}`)

  // --- [3] 路由顺序：attempts 不被 :id 遮蔽 --------------------------------
  await callTool('akg_quiz_answer', { question_id: qid, answer: 'B' })
  await callTool('akg_quiz_answer', { question_id: qid, answer: 'A' })
  const att = await req('GET', `/api/questions/${qid}/attempts`)
  check(
    att.status === 200 && Array.isArray(att.body?.attempts) && att.body.attempts.length === 2,
    '[3] /api/questions/:id/attempts 未被 /api/questions/:id 遮蔽（仍是 2 条历史）',
    `status=${att.status} n=${att.body?.attempts?.length}`,
  )

  // 统计随之更新
  const d2 = await req('GET', `/api/questions/${qid}`)
  check(d2.body?.attempt_count === 2 && typeof d2.body?.last_attempt_at === 'string', '[3b] 详情里的作答统计已更新', `n=${d2.body?.attempt_count}`)

  // --- [4] MCP akg_question_detail ------------------------------------------
  const md = await callTool('akg_question_detail', { question_id: qid })
  check(md?.question_id === qid && md?.content === b.content && md?.analyses?.length === 2, '[4] akg_question_detail 与 HTTP 详情一致')
  check(md?.relate_knowledge_ids?.includes(k.knowledge_id) === true, '[4b] MCP 详情同样带回关联知识点')

  // --- [5] update → 回读 -----------------------------------------------------
  const before = await callTool('akg_question_detail', { question_id: qid })
  const up = await callTool('akg_update_question', {
    question_id: qid,
    analysis: '线程共享地址空间，**但是**有独立的栈与寄存器。',
    answer: 'A',
  })
  check(up?.analysis?.includes('独立的栈与寄存器') === true, '[5a] PATCH 写入生效（返回体已更新）')
  const after = await callTool('akg_question_detail', { question_id: qid })
  check(
    after.analysis === '线程共享地址空间，**但是**有独立的栈与寄存器。',
    '[5b] 回读确认落库（不是「返回体变了、库里没变」）',
  )
  check(
    after.answer === 'A' && after.options.length === before.options.length,
    '[5c] PATCH 语义：未传的 answer/options 保持原值',
  )
  check(
    after.content === before.content && after.source_detail === before.source_detail,
    '[5d] 未传的题干 / 来源说明也保持原值',
  )

  // --- [6] analyses 整体替换边界 --------------------------------------------
  const rep = await callTool('akg_update_question', {
    question_id: qid,
    analyses: [{ title: '唯一解法', content: '只用一解。' }],
  })
  check(rep?.analyses?.length === 1, '[6a] analyses 传数组 = 整体替换（2 → 1）', `n=${rep?.analyses?.length}`)
  const back = await callTool('akg_update_question', { question_id: qid, analyses: [] })
  check(
    Array.isArray(back?.analyses) && back.analyses.length === 0,
    '[6b] analyses 传 [] = 退回单一 analysis（清空多解）',
    `n=${back?.analyses?.length}`,
  )

  // --- [7] akg_list_questions ------------------------------------------------
  // 先造出第二题（挂在另一个知识点下），否则「limit 截断」「按知识点过滤」两条断言
  // 会因为库里本来就只有 1 题而恒真——那是空转断言，注掉实现也不会变红。
  const ks2 = ks.create({ title: '虚拟内存', knowledge_type: 'mechanism' })
  await callTool('akg_create_question', { content: '页表的目的是什么？', relate_knowledge_ids: [ks2.knowledge_id] })

  const allList = await callTool('akg_list_questions', {})
  check(
    Array.isArray(allList) && allList.length >= 2 && allList.some((q) => q.question_id === qid),
    '[7a] 不传参 = 列全库（≥2 题）',
    `n=${allList?.length}`,
  )
  const byK = await callTool('akg_list_questions', { knowledge_id: k.knowledge_id })
  check(
    Array.isArray(byK) && byK.length === 1 && byK.every((q) => q.question_id === qid),
    '[7b] 传 knowledge_id = 只列该知识点的配套题（过滤真的在过滤）',
    `n=${byK?.length}`,
  )
  const limited = await callTool('akg_list_questions', { limit: 1 })
  check(
    Array.isArray(limited) && limited.length === 1 && allList.length > 1,
    '[7c] limit 生效（全库 >1 条时才截断到 1 条——否则这条断言无意义）',
    `n=${limited?.length} total=${allList.length}`,
  )
  // 另一侧：ks2 下只应有那 1 题（证明过滤不是「原样返回全库」）
  const byK2 = await callTool('akg_list_questions', { knowledge_id: ks2.knowledge_id })
  check(
    byK2.length === 1 && byK2.every((q) => q.question_id !== qid),
    '[7d] 另一个知识点只列出自己的题（不含 qid）',
    `n=${byK2.length}`,
  )

  // --- [8] 删除：清理从属数据 ------------------------------------------------
  // 注意 CommentService.add 收的是**驼峰**字段（targetType / targetId）。
  // 传成蛇形不会报错，只会静默返回 null——于是「评论有没有被清掉」就成了空转断言。
  const comments = new CommentService(seed)
  const madeComment = comments.add({
    targetType: 'question',
    targetId: qid,
    content: '这题解析太短',
    role: '学生',
  })
  check(madeComment !== null, '[8a0] 评论已真正建立（否则 [8e] 是空转断言）', JSON.stringify(madeComment?.comment_id ?? null))
  const attemptsRepo = new QuestionAttemptRepository(seed)
  check(attemptsRepo.countByQuestion(qid) === 2, '[8a] 删除前：作答历史 2 条', `n=${attemptsRepo.countByQuestion(qid)}`)
  check(
    new CommentService(seed).list('question', qid).length === 1,
    '[8a2] 删除前：该题评论 1 条',
    `n=${new CommentService(seed).list('question', qid).length}`,
  )

  const del = await callTool('akg_delete_question', { question_id: qid })
  check(del?.ok === true, '[8b] akg_delete_question 返回 ok', JSON.stringify(del))

  const dAfter = await req('GET', `/api/questions/${qid}`)
  check(dAfter.status === 404, '[8c] 删除后详情 404（软删对读路径同样不可见）', `status=${dAfter.status}`)
  check(
    attemptsRepo.countByQuestion(qid) === 0,
    '[8d] 作答历史被一并清理（不留「题目没了、历史还在」的半截数据）',
    `n=${attemptsRepo.countByQuestion(qid)}`,
  )
  const commentLeft = new CommentService(seed).list('question', qid)
  check(commentLeft.length === 0, '[8e] 该题评论被一并清理', `n=${commentLeft.length}`)

  // --- [9] 删除后列表不可见 --------------------------------------------------
  const allAfter = await callTool('akg_list_questions', {})
  check(!allAfter.some((q) => q.question_id === qid), '[9] 删除后全库列表不再出现该题', `n=${allAfter.length}`)

  // 删不存在的题 → 404（不能假装成功）
  let delMissingStatus = 0
  try {
    await callTool('akg_delete_question', { question_id: 'q_does_not_exist' })
  } catch (e) {
    delMissingStatus = e?.status ?? 0
  }
  check(delMissingStatus === 404, '[9b] 删不存在的题 → 404（不假装成功）', `status=${delMissingStatus}`)

  // --- [10] 版本历史 + 回滚（R22，对齐 knowledge_revisions / rollback） --------
  // 用一道**全新**的题：qid 在 [8] 已被删掉，拿旧题的版本去回滚新题只会得到一堆假结论。
  const qv = await callTool('akg_create_question', {
    content: '版本历史被试题',
    answer: 'v0',
    analysis: '初版解析',
    difficulty: 0.5,
  })
  const vid = qv.question_id

  // 取快照里的字段：`?.` + try/catch 是为了让「实现被注掉」时断言干净变红，
  // 而不是抛异常把后面几十条断言一起带走（崩了就看不出到底是哪条失守）。
  const snapOf = (rev) => {
    try {
      return JSON.parse(rev?.snapshot ?? '{}')
    } catch {
      return {}
    }
  }
  const revListOf = async (id) => {
    const r = await callTool('akg_question_revisions', { question_id: id })
    return Array.isArray(r) ? r : []
  }

  const rev0 = await revListOf(vid)
  check(rev0.length === 0, '[10a] 新建题还没有历史版本', `n=${rev0.length}`)

  await callTool('akg_update_question', { question_id: vid, answer: 'v1' })
  const rev1 = await revListOf(vid)
  check(rev1.length === 1, '[10b] 第一次编辑后产生 1 条历史版本', `n=${rev1.length}`)
  check(
    snapOf(rev1[0]).answer === 'v0',
    '[10c] 快照存的是**改前**状态（所以回滚才有意义）',
    String(snapOf(rev1[0]).answer),
  )
  check(/^edit #1$/.test(rev1[0]?.change_note ?? ''), '[10d] change_note 标注是第几次编辑', rev1[0]?.change_note ?? '')

  await callTool('akg_update_question', { question_id: vid, answer: 'v2', analysis: '第二版解析' })
  const rev2 = await revListOf(vid)
  const snapA = snapOf(rev2[0]).answer
  const snapB = snapOf(rev2[1]).answer
  check(rev2.length === 2, '[10e] 第二次编辑后 2 条', `n=${rev2.length}`)
  check(snapA === 'v1' && snapB === 'v0', '[10f] 列表最近优先（v1 在前、v0 在后）', `${snapA} / ${snapB}`)

  const rb = await tryTool('akg_rollback_question', {
    question_id: vid,
    revision_id: rev2[1]?.revision_id ?? 'rev_missing',
  })
  check(rb?.answer === 'v0', '[10g] 回滚返回体已是旧值', String(rb?.answer))
  const afterRb = await callTool('akg_question_detail', { question_id: vid })
  check(
    afterRb.answer === 'v0' && afterRb.analysis === '初版解析',
    '[10h] 回滚真的落库（答案与解析一起回退）',
    `${afterRb.answer} / ${afterRb.analysis}`,
  )
  const rev3 = await revListOf(vid)
  check(rev3.length === 3, '[10i] 回滚前先存了当前状态 → 历史 3 条（回滚本身可再回滚）', `n=${rev3.length}`)
  check(/before rollback/.test(rev3[0]?.change_note ?? ''), '[10j] 新增那条标注 before rollback', rev3[0]?.change_note ?? '')

  // 跨题回滚必须被拒：否则 A 题的 revision_id 能改 B 题，「历史」这个概念本身就废了。
  const qOther = await callTool('akg_create_question', { content: '另一道题', answer: 'other' })
  let crossStatus = 0
  try {
    await callTool('akg_rollback_question', {
      question_id: qOther.question_id,
      revision_id: rev3[0]?.revision_id ?? 'rev_missing',
    })
  } catch (e) {
    crossStatus = e?.status ?? 0
  }
  check(crossStatus === 404, '[10k] 用别的题的 revision_id 回滚 → 404（不串台）', `status=${crossStatus}`)
  const otherAfter = await callTool('akg_question_detail', { question_id: qOther.question_id })
  check(otherAfter.answer === 'other', '[10l] 被拒的回滚没有改动目标题', otherAfter.answer)

  const revMissing = await req('GET', '/api/questions/q_does_not_exist/revisions')
  check(revMissing.status === 404, '[10m] 不存在题目的版本列表 → 404', `status=${revMissing.status}`)

  // --- [11] akg_batch 支持题目 op（R22） --------------------------------------
  const bRes = await callTool('akg_batch', {
    ops: [
      {
        op: 'question_create',
        ref: 'bq',
        content: '批量建的题',
        question_type: 'short',
        answer: 'batch-1',
        difficulty: 0.2,
        relate_knowledge_ids: [k.knowledge_id],
      },
      { op: 'question_update', question_id: { $ref: 'bq' }, patch: { answer: 'batch-2' } },
      { op: 'question_delete', question_id: 'q_does_not_exist' }, // 故意失败
      { op: 'question_create', content: '失败后仍继续' }, // 尽力而为
    ],
  })
  const bResults = bRes?.results ?? []
  check(bResults.length === 4, '[11a] 返回 4 项逐项结果', `n=${bResults.length}`)
  check(
    bResults[0]?.ok === true && bResults[1]?.ok === true,
    '[11b] question_create + $ref 串联的 question_update 均成功',
    bResults.filter((r) => !r.ok).map((r) => r.error).join(' | '),
  )
  const bqId = bResults[0]?.question_id
  let bqRead = {}
  if (bqId) {
    try {
      bqRead = await callTool('akg_question_detail', { question_id: bqId })
    } catch {
      bqRead = {}
    }
  }
  check(bqRead.answer === 'batch-2', '[11c] 批量改题真的落库（不是「返回体变了库里没变」）', String(bqRead.answer))
  check(
    Array.isArray(bqRead.relate_knowledge_ids) && bqRead.relate_knowledge_ids.includes(k.knowledge_id),
    '[11d] 批量建题时挂的知识点已写入关联表',
    JSON.stringify(bqRead.relate_knowledge_ids),
  )
  check(bResults[2]?.ok === false, '[11e] 删不存在的题被单独标注失败', bResults[2]?.error ?? '')
  check(bResults[3]?.ok === true, '[11f] 默认尽力而为：失败后仍继续（既不是中断也不是静默跳过）')
  const bqRev = bqId ? await revListOf(bqId) : []
  check(
    bqRev.length === 1,
    '[11g] 批量 question_update 同样产生版本（单条与批量没有分叉成两条写路径）',
    `n=${bqRev.length}`,
  )

  // --- [12] R23 录入格式归一：题干里的选项要被搬进 options ---------------------
  // 这是「AI 不知道选项该写哪里」的直接后果（实测 20/46 道选择题 options 为空、
  // 选项全赖在题干里，且用单换行分隔）。写入路径必须自己纠正，不能指望调用方写对。
  const { questionFingerprint: fingerprintOf } = await import('../../packages/core/src/index.js')

  const dirtyCreate = await req('POST', '/api/questions', {
    type: 'choice', // 脏题型：库里真实出现过 42 次
    content: '以下哪个信号不能被捕获？\nA. SIGINT\nB. SIGKILL\nC. SIGALRM',
    options: [],
    answer: 'B',
    relate_knowledge_ids: [k.knowledge_id],
  })
  const dirtyId = dirtyCreate.body?.question_id
  check(dirtyCreate.status < 300 && !!dirtyId, '[12a] HTTP 建题成功（脏题型 choice 不该被拒）', `status=${dirtyCreate.status}`)
  const dRead = await req('GET', `/api/questions/${dirtyId}`)
  const dq = dRead.body ?? {}
  check(dq.type === 'single', '[12b] 题型别名收敛：choice → single', String(dq.type))
  check(
    dq.content === '以下哪个信号不能被捕获？',
    '[12c] 题干里的选项被搬走，只留真题干（这正是「堆在一行」的根因）',
    JSON.stringify(dq.content),
  )
  check(
    JSON.stringify(dq.options) === JSON.stringify(['SIGINT', 'SIGKILL', 'SIGALRM']),
    '[12d] 选项落进 options 且剥掉 A. 前缀',
    JSON.stringify(dq.options),
  )
  check(
    dq.content_hash ===
      fingerprintOf({ content: dq.content ?? '', options: dq.options ?? [], answer: dq.answer ?? '' }),
    '[12e] content_hash = 整题指纹（归一后的题干 + 选项 + 答案）',
  )

  // options 非空、题干里又抄了一份（实测 22 道）：两边一致才敢删题干那几行
  const dupRes = await req('POST', '/api/questions', {
    type: 'single',
    content: '下列哪个是互斥锁？\nA. mutex\nB. semaphore',
    options: ['A. mutex', 'B. semaphore'],
    answer: 'A',
  })
  const dupRead = await req('GET', `/api/questions/${dupRes.body?.question_id}`)
  check(
    dupRead.body?.content === '下列哪个是互斥锁？' &&
      JSON.stringify(dupRead.body?.options) === JSON.stringify(['mutex', 'semaphore']),
    '[12f] options 已存在时：剥掉它自带的 A. 前缀，并删掉题干里那份重复',
    `content=${JSON.stringify(dupRead.body?.content)} options=${JSON.stringify(dupRead.body?.options)}`,
  )

  const mismatchRes = await req('POST', '/api/questions', {
    type: 'single',
    content: '两边不一致的题\nA. 甲\nB. 乙',
    options: ['丙', '丁'],
    answer: 'A',
  })
  const mmRead = await req('GET', `/api/questions/${mismatchRes.body?.question_id}`)
  check(
    mmRead.body?.content === '两边不一致的题\nA. 甲\nB. 乙' &&
      JSON.stringify(mmRead.body?.options) === JSON.stringify(['丙', '丁']),
    '[12g] options 与题干不一致 → 一个字都不动（删哪边都是猜）',
    JSON.stringify(mmRead.body?.content),
  )

  // 非选择题：正文里的「见 A. 节」不是选项
  const shortRes = await req('POST', '/api/questions', {
    type: 'short',
    content: '简述信号处理函数的 5 条准则（推导见 A. 节）。',
    answer: '略',
  })
  check(
    shortRes.status < 300 && shortRes.body?.options?.length === 0,
    '[12h] 简答题不参与选项剥离（正文里的「A. 节」不是选项）',
    JSON.stringify(shortRes.body?.options),
  )

  // 只改题型：不该顺手改写正文（正文改动不可逆）
  const typeOnly = await req('PATCH', `/api/questions/${dirtyId}`, { type: 'multiple' })
  const tRead = await req('GET', `/api/questions/${dirtyId}`)
  check(
    typeOnly.status < 300 && tRead.body?.type === 'multiple' && tRead.body?.content === '以下哪个信号不能被捕获？',
    '[12i] 只改题型不改题干（剥离只在本次动过 content/options 时才允许）',
    `type=${tRead.body?.type} content=${JSON.stringify(tRead.body?.content)}`,
  )

  // PATCH 把选项塞回题干：同样要被搬走
  const patchDirty = await req('PATCH', `/api/questions/${dirtyId}`, {
    content: '改后的题干\nA. 一\nB. 二\nC. 三',
    options: [],
  })
  const pRead = await req('GET', `/api/questions/${dirtyId}`)
  check(
    patchDirty.status < 300 &&
      pRead.body?.content === '改后的题干' &&
      JSON.stringify(pRead.body?.options) === JSON.stringify(['一', '二', '三']),
    '[12j] PATCH 走同一条归一（HTTP 与 MCP 没有分叉成两条写路径）',
    `content=${JSON.stringify(pRead.body?.content)} options=${JSON.stringify(pRead.body?.options)}`,
  )

  // MCP 工具层同样归一（AI 实际就是走这条路进来的）
  const mcpRes = await callTool('akg_create_question', {
    type: 'choice',
    content: 'MCP 进来的脏题\nA. 甲\nB. 乙',
    options: [],
    answer: 'A',
  })
  const mcpRead = await callTool('akg_question_detail', { question_id: mcpRes.question_id })
  check(
    mcpRead.type === 'single' &&
      mcpRead.content === 'MCP 进来的脏题' &&
      JSON.stringify(mcpRead.options) === JSON.stringify(['甲', '乙']),
    '[12k] MCP akg_create_question 与 HTTP 同一条归一写路径',
    `type=${mcpRead.type} content=${JSON.stringify(mcpRead.content)} options=${JSON.stringify(mcpRead.options)}`,
  )

  console.log(`\n${pass}/${pass + failed} 通过`)
} finally {
  await backend.app.close()
  try {
    seed.close()
  } catch {
    // 已关闭则忽略
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // Windows 上 sqlite 句柄偶发未释放，忽略清理失败
  }
}

process.exit(failed > 0 ? 1 : 0)
