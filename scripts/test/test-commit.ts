// 写入层（commit.ts）测试：查重 → 挂载 → 落库 → 写边
//
// 重点不是「能不能落库」（apply 早就有测试），而是两个**只有装配起来才出错**的地方：
//   1. 挂载决策的 index 是「参与挂载的数组下标」，不是题目下标。中间少一次映射，
//      边会整体错位到别的题上，而统计（linked/links）看起来完全正常。
//   2. dry-run 与真跑必须走同一段代码：预览说挂 2 条、真跑挂 1 条，就是这里漏了分支。
//
// 运行：npx tsx scripts/test-commit.ts

import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import { commitQuestions, batchPrefix, priorImports } from '../../packages/core/src/ingest/commit.js'
import type { ExtractedQuestion } from '../../packages/core/src/ingest/extract.js'
import type { ChatResult, LLMConfig, ChatMessage } from '../../packages/core/src/llm/client.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'

function assert(cond: unknown, msg: string): void {
  if (cond) return
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    console.log(`✗ ${msg}（期望 ${e}，实际 ${a}）`)
    throw new Error(`断言失败: ${msg}（期望 ${e}，实际 ${a}）`)
  }
}

const EXISTING = '求极限 $\\lim_{x\\to 0}\\frac{\\sin x}{x}$ 的值，并说明理由。'

function mkQuestion(content: string): ExtractedQuestion {
  return {
    content,
    options: [],
    type: 'short',
    answer: '解答见解析',
    answer_origin: 'original',
    source_detail: 'test-commit',
  }
}

/** 假模型：按 system prompt 分派。查重返回「重复」，挂载返回整批都挂 K2。 */
function makeChat(seen: { judge: number; link: number }): ChatFn {
  return async (_cfg: LLMConfig, messages: ChatMessage[]): Promise<ChatResult> => {
    const sys = String(messages[0]?.content ?? '')
    const user = String(messages[1]?.content ?? '')
    let content = '{}'
    if (sys.includes('查重员')) {
      seen.judge++
      const id = user.match(/q_[A-Za-z0-9_-]+/)?.[0] ?? ''
      content = JSON.stringify({ verdict: 'duplicate', target_id: id, reason: '题干与已有题一致' })
    } else if (user.includes('【知识点树】')) {
      seen.link++
      const n = (user.match(/^Q\d+：/gm) ?? []).length
      content = JSON.stringify({
        picks: Array.from({ length: n }, (_, i) => ({
          q: i + 1,
          nodes: [{ id: 'K2', confidence: 0.9, reason: '一元函数极限' }],
        })),
      })
    }
    return { content, finish_reason: 'stop', truncated: false }
  }
}

function edgeCount(db: DB, qid: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM question_knowledge WHERE question_id = ?').get(qid) as { n: number }).n
}
function questionCount(db: DB): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM question WHERE deleted_at IS NULL').get() as { n: number }).n
}

function seed(): { db: DB; algId: string; existingId: string } {
  const db = openDatabase(':memory:')
  const knowledge = new KnowledgeRepository(db)
  // 必须显式给 parent_id + sort_order：都建成根节点的话，目录按标题排序，
  // 编号会变成「代数 K1 / 几何 K2 / 数学 K3」，测试里写的 K2 就指错了节点。
  const math = knowledge.create({ title: '数学', sort_order: 1 })
  const alg = knowledge.create({ title: '代数', parent_id: math.knowledge_id, sort_order: 1 })
  knowledge.create({ title: '几何', parent_id: math.knowledge_id, sort_order: 2 })
  const existing = new QuestionRepository(db).create({ content: EXISTING, type: 'short' })
  return { db, algId: alg.knowledge_id, existingId: existing.question_id }
}

const QS: ExtractedQuestion[] = [
  mkQuestion('计算 $\\int_0^1 x^2\\,dx$ 的值。'),
  // 与库里已有题同骨架，但答案不同 → 指纹不同，只有查重能认出来
  { ...mkQuestion(EXISTING), answer: '答案是 1。' },
  mkQuestion('求抛物线 $y=x^2$ 在点 $(1,1)$ 处的切线方程。'),
]

async function caseLinkMapping(): Promise<void> {
  const { db, algId, existingId } = seed()
  const seen = { judge: 0, link: 0 }
  try {
    const rep = await commitQuestions({
      db,
      questions: QS,
      sourceHash: 'a'.repeat(64),
      apply: true,
      chat: makeChat(seen),
    })

    eq('3-1 两题新建、一题判重', [rep.applied?.created, rep.applied?.skipped], [2, 1])
    eq('3-1b 查重判定确实发生过', seen.judge, 1)
    eq('3-1c 第 2 题判重复', rep.dedup?.decisions[1]?.verdict, 'duplicate')
    eq('3-1d 判重目标是被种进去的那道', rep.dedup?.decisions[1]?.target_id, existingId)

    const created = rep.applied!.items.filter((i) => i.status === 'created')
    const q1 = created.find((i) => i.index === 0)!.question_id!
    const q3 = created.find((i) => i.index === 2)!.question_id!
    eq('3-2 新建题的挂载边各 1 条', [edgeCount(db, q1), edgeCount(db, q3)], [1, 1])
    // 这条是核心：如果 linkIdx 映射写错，边会落到被判重的那道题（index 1）上
    eq('3-2b 判重的题一条边都没有', rep.applied!.items.find((i) => i.index === 1)?.status, 'skipped')
    eq('3-2c 库里只有 2 条边', (db.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get() as { n: number }).n, 2)
    eq('3-2d 挂载的节点是代数', rep.link?.decisions[0]?.picks[0]?.path, '数学 › 代数')
    eq('3-2e 挂载统计与实际边数一致', rep.linkWrite?.links, 2)
    void algId
  } finally {
    closeDatabase()
  }
}

async function caseDryRun(): Promise<void> {
  const { db } = seed()
  const seen = { judge: 0, link: 0 }
  try {
    const before = questionCount(db)
    const rep = await commitQuestions({
      db,
      questions: QS,
      sourceHash: 'b'.repeat(64),
      apply: false,
      chat: makeChat(seen),
    })
    eq('4-1 dry-run 仍做查重与挂载', [seen.judge > 0, rep.link?.stats.links], [true, 2])
    eq('4-1b dry-run 一条题都不写', questionCount(db), before)
    eq('4-1c dry-run 一条边都不写', (db.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get() as { n: number }).n, 0)
    eq('4-1d 不产出 applied', rep.applied, null)
    eq('4-1e 没有问题项', rep.problems, [])
  } finally {
    closeDatabase()
  }
}

async function caseLinkFailure(): Promise<void> {
  // 空知识库 → buildKnowledgeOutline 抛错 → 挂载整体失败，但**不能**阻断落库
  const db = openDatabase(':memory:')
  const seen = { judge: 0, link: 0 }
  try {
    const rep = await commitQuestions({
      db,
      questions: QS,
      sourceHash: 'c'.repeat(64),
      apply: true,
      chat: makeChat(seen),
    })
    eq('5-1 挂载失败仍落库', rep.applied?.created, 3)
    eq('5-1b 失败要进 problems', rep.problems.some((p) => p.includes('挂载整体失败')), true)
    eq('5-1c 挂载结果为空', rep.link, null)
    eq('5-1d 没有边', (db.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get() as { n: number }).n, 0)
  } finally {
    closeDatabase()
  }
}

async function caseForce(): Promise<void> {
  const { db } = seed()
  const seen = { judge: 0, link: 0 }
  try {
    // force 时查重判定注定作废，不该再烧模型调用
    const rep = await commitQuestions({
      db,
      questions: QS,
      sourceHash: 'd'.repeat(64),
      apply: true,
      force: true,
      chat: makeChat(seen),
    })
    eq('6-1 force 跳过查重判定', seen.judge, 0)
    eq('6-1b force 三题全部新建', rep.applied?.created, 3)
    eq('6-1c 不产出查重结果', rep.dedup, null)
  } finally {
    closeDatabase()
  }
}

async function casePriorImports(): Promise<void> {
  const { db } = seed()
  const seen = { judge: 0, link: 0 }
  const hash = 'e'.repeat(64)
  try {
    eq('7-1 导入前没有批次', priorImports(db, hash), [])
    await commitQuestions({ db, questions: QS.slice(0, 1), sourceHash: hash, apply: true, chat: makeChat(seen) })
    const prior = priorImports(db, hash)
    eq('7-2 导入后能查到 1 个批次', prior.length, 1)
    eq('7-2b 批次前缀口径一致', prior[0]?.batch.startsWith(batchPrefix(hash)), true)
    eq('7-3 换一个 hash 查不到', priorImports(db, 'f'.repeat(64)), [])
  } finally {
    closeDatabase()
  }
}

async function caseBackfill(): Promise<void> {
  // 库里那条答案为空 → 判重跳过，但要把这次拿到的答案补进去
  {
    const { db, existingId } = seed()
    const seen = { judge: 0, link: 0 }
    try {
      const rep = await commitQuestions({
        db,
        questions: [{ ...mkQuestion(EXISTING), answer: '答案是 1。' }],
        sourceHash: 'g'.repeat(64),
        apply: true,
        chat: makeChat(seen),
      })
      eq('8-1 判重跳过不新建', [rep.applied?.created, rep.applied?.skipped], [0, 1])
      eq('8-2 补写 1 题', rep.backfilled, 1)
      eq('8-2b 库里的答案被补上', new QuestionRepository(db).findById(existingId)?.answer, '答案是 1。')
      eq('8-2c 题目数没变', questionCount(db), 1)
    } finally {
      closeDatabase()
    }
  }

  // 库里那条已经有答案 → 一个字都不能改（可能是人工改过的）
  {
    const db = openDatabase(':memory:')
    new KnowledgeRepository(db).create({ title: '数学' })
    const repo = new QuestionRepository(db)
    const kept = repo.create({ content: EXISTING, type: 'short', answer: '人工确认过的答案' })
    try {
      const rep = await commitQuestions({
        db,
        questions: [{ ...mkQuestion(EXISTING), answer: '机器给的另一个答案' }],
        sourceHash: 'h'.repeat(64),
        apply: true,
        chat: makeChat({ judge: 0, link: 0 }),
      })
      eq('8-3 不补已有答案的题', rep.backfilled, 0)
      eq('8-3b 原答案没被覆盖', repo.findById(kept.question_id)?.answer, '人工确认过的答案')
    } finally {
      closeDatabase()
    }
  }

  // --no-backfill：只报告不写
  {
    const { db, existingId } = seed()
    try {
      const rep = await commitQuestions({
        db,
        questions: [{ ...mkQuestion(EXISTING), answer: '答案是 1。' }],
        sourceHash: 'i'.repeat(64),
        apply: true,
        backfillAnswers: false,
        chat: makeChat({ judge: 0, link: 0 }),
      })
      eq('8-4 关掉补写后不写', rep.backfilled, 0)
      eq('8-4b 库里仍是空答案', new QuestionRepository(db).findById(existingId)?.answer, '')
    } finally {
      closeDatabase()
    }
  }
}

async function caseJudgeFailureVisible(): Promise<void> {
  // 查重判定失败 → 降级成「新建」。这是保守方向的错（多一道重复题），
  // 必须点名是哪几道；只报计数等于没说。
  const { db } = seed()
  const logs: string[] = []
  try {
    const rep = await commitQuestions({
      db,
      questions: [mkQuestion(EXISTING)],
      sourceHash: 'j'.repeat(64),
      apply: true,
      // 确定性错误（不触发重试），模拟「模型输出看不懂」
      chat: async () => {
        throw new Error('模型输出无法解析')
      },
      log: (s) => logs.push(s),
    })
    eq('9-1 判定失败仍按新题写入', rep.applied?.created, 1)
    eq('9-2 要点名第 1 题', logs.some((l) => l.includes('判定失败') && l.includes('#1')), true)
    eq(
      '9-2b 进 problems（报告不能装作成功）',
      rep.problems.some((p) => p.includes('查重判定失败') && p.includes('#1')),
      true,
    )
  } finally {
    closeDatabase()
  }
}

async function caseJudgeRetry(): Promise<void> {
  // 一次网络抖动不该变成「判新」：这条链路接了 withTransientRetry 才会重试
  const { db, existingId } = seed()
  let calls = 0
  try {
    const rep = await commitQuestions({
      db,
      questions: [mkQuestion(EXISTING)],
      sourceHash: 'k'.repeat(64),
      apply: true,
      // 必须关掉挂载：`chat` 是查重与挂载共用的，不关的话第 2 次调用是挂载，
      // 「重试了一次」会被它偶然满足，测出来的结论是假的。
      link: false,
      chat: async () => {
        calls++
        if (calls === 1) {
          const e = new Error('fetch failed') as Error & { code?: string }
          e.code = 'LLM_REQUEST_FAILED'
          throw e
        }
        return {
          content: JSON.stringify({ verdict: 'duplicate', target_id: existingId, reason: '题干一致' }),
          finish_reason: 'stop',
          truncated: false,
        }
      },
    })
    eq('10-1 瞬时失败会重试一次', calls, 2)
    eq('10-2 重试后判定生效（不新建）', [rep.applied?.created, rep.applied?.skipped], [0, 1])
    eq('10-2b 没有判定失败的告警', rep.problems, [])
  } finally {
    closeDatabase()
  }
}

async function main(): Promise<void> {
  await caseLinkMapping()
  await caseDryRun()
  await caseLinkFailure()
  await caseForce()
  await casePriorImports()
  await caseBackfill()
  await caseJudgeFailureVisible()
  await caseJudgeRetry()
  console.log('✅ 写入层测试全部通过')
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
