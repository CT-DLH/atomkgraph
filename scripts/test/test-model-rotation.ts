// 模型轮换单测：失败换模型、记住成功者、空正文/非 JSON 也算失败、冷却与恢复。
// 全部用注入的 invoke 替身，不打网络。

import { createRotatingChat, resolveModelChain, DEFAULT_FALLBACK_MODELS, modelProfileOf, type InvokeFn, type RotateEvent } from '../../packages/core/src/llm/rotate.js'
import { chat } from '../../packages/core/src/llm/client.js'
import { extractSectionGuide, extractSectionKnowledge } from '../../packages/core/src/ingest/extract-knowledge.js'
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

const CFG = { provider: 'mock' as const, model: 'primary', apiKey: 'x' }
const MODELS = ['primary', 'backup-a', 'backup-b']
const okResult = (content = '{"a":1}') => ({ content, finish_reason: 'stop', truncated: false })

/** 每个模型的行为：ok / empty / notjson / throw。默认 ok */
function invokeOf(behaviors: Record<string, string>): { invoke: InvokeFn; calls: string[]; opts: Array<Record<string, unknown>> } {
  const calls: string[] = []
  const opts: Array<Record<string, unknown>> = []
  const invoke: InvokeFn = async (cfg, _messages, callOpts) => {
    calls.push(cfg.model)
    opts.push({ ...(callOpts ?? {}) })
    const b = behaviors[cfg.model] ?? 'ok'
    if (b === 'throw') throw new Error(`${cfg.model} 超时`)
    if (b === 'empty') return { content: '', finish_reason: 'stop', truncated: false }
    if (b === 'notjson') return { content: '这是一段自然语言说明。', finish_reason: 'stop', truncated: false }
    if (b === 'trunc') return { content: '{"a":1', finish_reason: 'length', truncated: true }
    return okResult()
  }
  return { invoke, calls, opts }
}

async function main(): Promise<void> {
  console.log('§1 轮换列表解析')
  {
    const d = resolveModelChain(undefined, { LLM_CHAT_MODEL: 'primary' } as NodeJS.ProcessEnv)
    eq('1-1 默认 = 现役模型打头', d[0], 'primary')
    eq('1-2 后面接实测备胎', d.slice(1), [...DEFAULT_FALLBACK_MODELS])
    eq('1-3 --models 全量覆盖', resolveModelChain('a,b', {} as NodeJS.ProcessEnv), ['a', 'b'])
    eq('1-4 去重且保序', resolveModelChain('b,a,b,c', {} as NodeJS.ProcessEnv), ['b', 'a', 'c'])
    eq('1-5 环境变量兜底', resolveModelChain(undefined, { LLM_CHAT_MODELS: 'x, y' } as NodeJS.ProcessEnv), ['x', 'y'])
  }

  console.log('§2 首选成功：不切换')
  {
    const { invoke, calls } = invokeOf({})
    const events: RotateEvent[] = []
    const r = createRotatingChat({ models: MODELS, base: CFG, invoke, onEvent: (e) => events.push(e) })
    const out = await r.chat(CFG, [], { json: true })
    eq('2-1 只调了首选', calls, ['primary'])
    eq('2-2 返回的正文', out.content, '{"a":1}')
    eq('2-3 没有切换', r.stats().switches, 0)
    eq('2-4 没发事件', events.length, 0)
  }

  console.log('§3 首选挂住：自动切到下一个，并记住它')
  {
    const { invoke, calls } = invokeOf({ primary: 'throw' })
    const events: RotateEvent[] = []
    const r = createRotatingChat({ models: MODELS, base: CFG, invoke, onEvent: (e) => events.push(e) })
    let out: Awaited<ReturnType<InvokeFn>> | null = null
    try {
      out = await r.chat(CFG, [], {})
    } catch (e) {
      // 轮换链里还有可用模型时不该把错误抛给调用方；不 catch 会让进程直接崩、看不到断言
      check('3-0 轮换不该把错误抛给调用方', false, String(e))
    }
    eq('3-1 依次尝试两个', calls, ['primary', 'backup-a'])
    eq('3-2 拿到第二个的结果', out?.content, '{"a":1}')
    eq('3-3 切换计数', r.stats().switches, 1)
    eq('3-4 首选已改为成功者', r.stats().preferred, 'backup-a')
    eq('3-5 事件说明换谁', events[0]?.to, 'backup-a')
    // 第二次调用不该再撞挂掉的 primary（冷却 + preferred 都指向 backup-a）
    calls.length = 0
    try {
      await r.chat(CFG, [], {})
    } catch {
      /* 3-0 已经记下了异常 */
    }
    eq('3-6 后续请求直接从成功者开始', calls, ['backup-a'])
  }

  console.log('§4 空正文 / 非 JSON 也算失败（推理模型交白卷是 HTTP 200）')
  {
    const a = invokeOf({ primary: 'empty' })
    const r1 = createRotatingChat({ models: MODELS, base: CFG, invoke: a.invoke })
    await r1.chat(CFG, [], {})
    eq('4-1 空正文触发换模型', a.calls, ['primary', 'backup-a'])

    const b = invokeOf({ primary: 'notjson' })
    const r2 = createRotatingChat({ models: MODELS, base: CFG, invoke: b.invoke })
    await r2.chat(CFG, [], { json: true })
    eq('4-2 json 模式下非 JSON 触发换模型', b.calls, ['primary', 'backup-a'])

    const c = invokeOf({ primary: 'notjson' })
    const r3 = createRotatingChat({ models: MODELS, base: CFG, invoke: c.invoke })
    await r3.chat(CFG, [], {})
    eq('4-3 非 json 模式不管正文形态', c.calls, ['primary'])
  }

  console.log('§5 整条链都失败：抛最后一次真实错误 + exhausted 事件')
  {
    const { invoke, calls } = invokeOf({ primary: 'throw', 'backup-a': 'throw', 'backup-b': 'throw' })
    const events: RotateEvent[] = []
    const r = createRotatingChat({ models: MODELS, base: CFG, invoke, onEvent: (e) => events.push(e) })
    let msg = ''
    try {
      await r.chat(CFG, [], {})
    } catch (e) {
      msg = (e as Error).message
    }
    eq('5-1 三个都试过', calls, MODELS)
    eq('5-2 抛的是最后一个模型的错', msg, 'backup-b 超时')
    eq('5-3 有 exhausted 事件', events.at(-1)?.kind, 'exhausted')
    eq('5-4 切换两次', r.stats().switches, 2)
  }

  console.log('§6 冷却：期内跳过，到期重新探活（模型修好能自动回切）')
  {
    let clock = 0
    const behaviors: Record<string, string> = { primary: 'throw' }
    const calls: string[] = []
    const invoke: InvokeFn = async (cfg) => {
      calls.push(cfg.model)
      if (behaviors[cfg.model] === 'throw') throw new Error('挂了')
      return okResult()
    }
    const r = createRotatingChat({
      models: MODELS,
      base: CFG,
      invoke,
      now: () => clock,
      cooldownMs: 1000,
    })
    await r.chat(CFG, [], {})
    calls.length = 0
    clock = 500
    await r.chat(CFG, [], {})
    eq('6-1 冷却期内不重试挂掉的模型', calls, ['backup-a'])
    eq('6-2 首选仍是 backup-a', r.stats().preferred, 'backup-a')

    // 到期后 primary 修好 → 应该重新探活并回切
    behaviors.primary = 'ok'
    calls.length = 0
    clock = 2000
    await r.chat(CFG, [], {})
    eq('6-3 冷却到期重新尝试首选', calls[0], 'primary')
    eq('6-4 修好后自动回切到首选', r.stats().preferred, 'primary')
  }

  console.log('§6b 冷却期内失败模型不占一次尝试')
  {
    let clock = 0
    const behaviors: Record<string, string> = { primary: 'throw' }
    const calls: string[] = []
    const invoke: InvokeFn = async (cfg) => {
      calls.push(cfg.model)
      if (behaviors[cfg.model] === 'throw') throw new Error('挂了')
      return okResult()
    }
    const r = createRotatingChat({ models: MODELS, base: CFG, invoke, now: () => clock, cooldownMs: 1000 })
    await r.chat(CFG, [], {}) // primary 失败 → backup-a 成功，primary 进冷却
    behaviors['backup-a'] = 'throw'
    behaviors['backup-b'] = 'throw'
    calls.length = 0
    let threw = false
    try {
      await r.chat(CFG, [], {})
    } catch {
      threw = true
    }
    eq('6b-1 两个备胎都挂时整条链失败', threw, true)
    // 冷却正常时 primary 会被跳过；不跳冷却就会多出一次对挂掉模型的尝试
    eq('6b-2 冷却中的 primary 不该再被尝试', calls, ['backup-a', 'backup-b'])
  }

  console.log('§7 单次尝试超时必须覆盖：挂住的首选项不能按全局 180s 等')
  {
    const { invoke, opts } = invokeOf({})
    const r = createRotatingChat({ models: MODELS, base: CFG, invoke, timeoutMs: 12_345 })
    await r.chat(CFG, [], { maxTokens: 4096 })
    eq('7-1 传下去的是轮换超时', opts[0]?.timeoutMs, 12_345)
    eq('7-2 其他调用参数原样保留', opts[0]?.maxTokens, 4096)
  }

  console.log('§9 截断与「导读走 chat()」这条漏点')
  {
    const a = invokeOf({ primary: 'trunc' })
    const r1 = createRotatingChat({ models: MODELS, base: CFG, invoke: a.invoke })
    await r1.chat(CFG, [], {})
    eq('9-1 自然语言截断触发换模型', a.calls, ['primary', 'backup-a'])

    const b = invokeOf({ primary: 'trunc' })
    const r2 = createRotatingChat({ models: MODELS, base: CFG, invoke: b.invoke })
    await r2.chat(CFG, [], { json: true })
    eq('9-2 json 截断交给下游 json-repair，不换模型', b.calls, ['primary'])

    // chat() 的第 4 参数注入：全章 30+ 个容器导读原本都绕过轮换、卡死在挂掉的 SPLIT 模型上
    const c = invokeOf({ primary: 'throw' })
    const r3 = createRotatingChat({ models: MODELS, base: CFG, invoke: c.invoke })
    const text = await chat(CFG, [], {}, r3.chat)
    eq('9-3 chat() 也走轮换注入', text, '{"a":1}')
    eq('9-4 确实换了模型', c.calls, ['primary', 'backup-a'])

    // 真正调一遍 extractSectionGuide，确认它把 opts.chat 传下去了
    const d = invokeOf({ primary: 'throw' })
    const r4 = createRotatingChat({ models: MODELS, base: CFG, invoke: d.invoke })
    const sec = { path: 'X', title: 'X', body: '一段正文', children: [] } as unknown as FlatSection
    const guide = await extractSectionGuide(sec, { cfg: CFG, chat: r4.chat })
    eq('9-5 导读拿到了模型结果', guide, '{"a":1}')
    eq('9-6 导读链路真的走了轮换', d.calls, ['primary', 'backup-a'])
  }

  console.log('§10 模型私有参数：glm 必须带 reasoning_effort=low 且超时放宽')
  {
    const g = modelProfileOf('z-ai/glm-5.3-flash')
    eq('10-1 glm 带 low', g.extraBody, { reasoning_effort: 'low' })
    eq('10-2 glm 超时 240s', g.timeoutMs, 240_000)
    eq('10-3 普通模型没有私有参数', modelProfileOf('nvidia/nemotron-3.5-bolt-e4b'), {})

    const a = invokeOf({})
    const r = createRotatingChat({
      models: ['z-ai/glm-5.3-flash', 'bolt'],
      base: CFG,
      invoke: a.invoke,
      timeoutMs: 12_345,
    })
    await r.chat(CFG, [], { json: true, maxTokens: 8192 })
    eq('10-4 glm 请求真的带 low', (a.opts[0]?.extraBody as Record<string, unknown>)?.reasoning_effort, 'low')
    eq('10-5 glm 请求超时被放宽', a.opts[0]?.timeoutMs, 240_000)
    eq('10-6 json / maxTokens 原样保留', [a.opts[0]?.json, a.opts[0]?.maxTokens], [true, 8192])

    const b = invokeOf({})
    const r2 = createRotatingChat({ models: ['bolt'], base: CFG, invoke: b.invoke, timeoutMs: 12_345 })
    await r2.chat(CFG, [], {})
    eq('10-7 普通模型仍用全局超时', b.opts[0]?.timeoutMs, 12_345)
    eq('10-8 普通模型不带 extraBody', b.opts[0]?.extraBody, undefined)

    const c = invokeOf({})
    const r3 = createRotatingChat({ models: ['z-ai/glm-5.3-flash'], base: CFG, invoke: c.invoke })
    await r3.chat(CFG, [], { extraBody: { seed: 7 } })
    eq('10-9 调用方自带的 extraBody 要合并而不是被覆盖', c.opts[0]?.extraBody, {
      seed: 7,
      reasoning_effort: 'low',
    })
  }

  console.log('§11 拆解调用的注入参数不能丢（全章坏 JSON 的真因）')
  {
    const calls: Array<Record<string, unknown>> = []
    const invoke: InvokeFn = async (_cfg, _msgs, callOpts) => {
      calls.push({ ...(callOpts ?? {}) })
      return okResult('{"children":[{"title":"A","content":"讲 A"}]}')
    }
    const sec = { path: 'X', title: 'X', body: '一段教材正文', children: [] } as unknown as FlatSection
    await extractSectionKnowledge(sec, { cfg: CFG, chat: invoke, shape: false })
    eq('11-1 拆解调用要求 JSON 模式', calls[0]?.json, true)
    eq('11-2 拆解调用给足 8192 tokens', calls[0]?.maxTokens, 8192)
  }

  console.log('§12 流式不套用轮换的 120s / 模型档 240s（否则放开上限又白改）')
  {
    const a = invokeOf({})
    const r = createRotatingChat({ models: MODELS, base: CFG, invoke: a.invoke, timeoutMs: 12_345 })
    await r.chat(CFG, [], { stream: true })
    eq('12-1 流式未显式给超时 → 留给 client 的 LLM_STREAM_MAX_MS', a.opts[0]?.timeoutMs, undefined)

    const b = invokeOf({})
    const r2 = createRotatingChat({ models: ['z-ai/glm-5.3-flash'], base: CFG, invoke: b.invoke, timeoutMs: 12_345 })
    await r2.chat(CFG, [], { stream: true })
    eq('12-2 流式不套 glm 的 240s 档', b.opts[0]?.timeoutMs, undefined)

    const c = invokeOf({})
    const r3 = createRotatingChat({ models: MODELS, base: CFG, invoke: c.invoke, timeoutMs: 12_345 })
    await r3.chat(CFG, [], { stream: true, timeoutMs: 700_000 })
    eq('12-3 调用方显式给的流式超时原样保留', c.opts[0]?.timeoutMs, 700_000)
  }

  console.log('\n' + `${pass} passed, ${fail} failed`)
  if (fail) process.exit(1)
}

void main()
