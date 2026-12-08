// 答案回填的**分批调度**测试（注入假模型，不调真 LLM）
//
// 分批本身有三个只有测了才看得见的坑：
//   1. 批内编号必须从 1 重来——给全局编号，模型会去答案册里找「第 7 题」然后整批报无对应；
//   2. 跨批一稿多投——批内已拦，但「第一批的第 1 题」和「第二批的第 1 题」拿到同一段解答
//      只有合并后才看得见；
//   3. 某批失败必须整体中止——否则落库的是「一批有答案、一批全空」，而库里的表现
//      只是「这 11 题里有 5 题没答案」，和「这卷子本来就没答案」分不开。
//
// 运行：npx tsx scripts/test-answer-bind-batch.ts

import {
  bindAnswersToQuestions,
  type BindQuestion,
  type BindResult,
} from '../../packages/core/src/ingest/answer-bind.js'
import type { LLMConfig, ChatMessage } from '../../packages/core/src/llm/client.js'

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

/** 11 道题的清单：刚好要分成 6 + 5 两批 */
const qs: BindQuestion[] = Array.from({ length: 11 }, (_, i) => ({
  index: i,
  content: `第 ${i + 1} 道题的题干开头，用来让模型对齐题号`,
  type: 'short' as const,
}))

const LONG = '将原式化为二重积分后逐项计算，最终得到 16/15，过程略。'.repeat(3)

interface Recorder {
  prompts: string[]
}

/** 假模型：按提示里的 `#N` 行数产出同样多条答案，答案内容由 answerFor 决定 */
function makeChat(
  rec: Recorder,
  answerFor: (localIdx: number, callIdx: number) => string,
  opts: { throwOnCall?: number } = {},
): typeof import('../../packages/core/src/llm/client.js').chat {
  return async (_cfg: LLMConfig, messages: ChatMessage[]): Promise<string> => {
    const callIdx = rec.prompts.length
    rec.prompts.push(String(messages[messages.length - 1]?.content ?? ''))
    if (opts.throwOnCall === callIdx) throw new Error('上游炸了')
    const n = (rec.prompts[callIdx]!.match(/^#\d+ /gm) ?? []).length
    const items = Array.from({ length: n }, (_, i) => ({
      index: i + 1,
      answer: answerFor(i, callIdx),
      analysis: '',
    }))
    return JSON.stringify({ items })
  }
}

async function main(): Promise<void> {
  // 2-1 11 题 / 默认批大小 6 → 两次调用，全局下标原样还原
  {
    const rec: Recorder = { prompts: [] }
    const r: BindResult = await bindAnswersToQuestions(qs, '答案册正文', {
      chat: makeChat(rec, (i, c) => `第 ${c * 6 + i + 1} 题的解答，内容${c}-${i}`),
    })
    eq('2-1 分成两批', rec.prompts.length, 2)
    eq('2-1b 两次调用计数', r.llm_calls, 2)
    eq('2-1c 11 题全部回填', r.items.length, 11)
    eq(
      '2-1d 全局下标 0..10 原样还原',
      r.items.map((i) => i.index),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    )
    eq('2-1e 第 7 题拿到的是第二块的答案', r.items[6]?.answer, '第 7 题的解答，内容1-0')
    eq('2-1f 无未匹配', r.unmatched, [])
  }

  // 2-2 批内编号必须从 1 开始：否则模型会去找「第 7 题」这条根本不存在的题号
  {
    const rec: Recorder = { prompts: [] }
    await bindAnswersToQuestions(qs, '答案册正文', { chat: makeChat(rec, () => 'x') })
    const second = rec.prompts[1] ?? ''
    assert(second.includes('#1 '), '2-2 第二批要从 #1 开始编号')
    assert(second.includes('题目清单（共 5 题）'), '2-2b 第二批只列 5 题')
    assert(!second.includes('#7 '), '2-2c 第二批不能出现全局编号 #7')
  }

  // 2-3 跨批一稿多投：两批各把「本批第 1 题」贴上同一段长解答 → 后者丢弃并留痕
  {
    const rec: Recorder = { prompts: [] }
    const r = await bindAnswersToQuestions(qs, '答案册正文', {
      chat: makeChat(rec, (i) => (i === 0 ? LONG : `独一无二的解答 ${i}，长度足够用来区分。`)),
    })
    eq('2-3 跨批重复的丢掉一条', r.items.length, 10)
    eq('2-3b 第 7 题被丢弃', r.items.some((i) => i.index === 6), false)
    assert(
      r.problems.some((p) => p.includes('跨批') && p.includes('第 7 题')),
      `2-3c 要报跨批一稿多投，实际：${r.problems.join(' | ')}`,
    )
  }

  // 2-4 某批失败 → 整体抛错，不返回半批结果
  {
    const rec: Recorder = { prompts: [] }
    let err = ''
    try {
      await bindAnswersToQuestions(qs, '答案册正文', {
        chat: makeChat(rec, () => '答案', { throwOnCall: 1 }),
      })
    } catch (e) {
      err = (e as Error).message
    }
    assert(err.includes('第 7–11 题'), `2-4 要指出失败范围，实际：${err}`)
    assert(err.includes('未写库'), '2-4b 要说明没有落库（重跑不需要 --force）')
    assert(err.includes('上游炸了'), '2-4c 保留原始错误，不要换成「重试失败」空壳')
  }

  // 2-5 题数少于批大小：只调一次
  {
    const rec: Recorder = { prompts: [] }
    const r = await bindAnswersToQuestions(qs.slice(0, 3), '答案册正文', {
      chat: makeChat(rec, (i) => `解答 ${i}`),
    })
    eq('2-5 一批就够', rec.prompts.length, 1)
    eq('2-5b 三题回填', r.items.length, 3)
  }

  // 2-6 没有答案册：一次都不该调
  {
    const rec: Recorder = { prompts: [] }
    const r = await bindAnswersToQuestions(qs, '   ', { chat: makeChat(rec, () => 'x') })
    eq('2-6 不调模型', rec.prompts.length, 0)
    eq('2-6b 全部未匹配', r.unmatched.length, 11)
    assert(r.problems.some((p) => p.includes('答案册是空文本')), '2-6c 要说清原因')
  }

  // 2-7 没有题目：一次都不该调
  {
    const rec: Recorder = { prompts: [] }
    const r = await bindAnswersToQuestions([], '答案册正文', { chat: makeChat(rec, () => 'x') })
    eq('2-7 不调模型', rec.prompts.length, 0)
    eq('2-7b llm_calls 为 0', r.llm_calls, 0)
  }

  // 2-8 batchSize 可调：3 题一批 → 11 题分成 4 批
  {
    const rec: Recorder = { prompts: [] }
    const r = await bindAnswersToQuestions(qs, '答案册正文', {
      batchSize: 3,
      chat: makeChat(rec, (i, c) => `第 ${c}-${i} 题解答，内容唯一`),
    })
    eq('2-8 四批', rec.prompts.length, 4)
    eq('2-8b 11 题仍全部回填', r.items.length, 11)
  }

  console.log('✅ 答案回填分批调度测试全部通过')
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
