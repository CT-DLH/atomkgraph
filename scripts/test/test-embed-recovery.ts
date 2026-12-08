// Embedding 中断恢复测试：网络抖动/断连/body 卡住时不能永久挂起，要能重试/拆批恢复。
//
// 背景：2026-11-17 network outage 时整条录入流水线卡在「向量化 128/176」一小时——
// 响应头到了但 body 不来时，AbortSignal 只约束到 fetch() 返回头，res.json() 永久挂起。
//
// 运行：npx tsx scripts/test-embed-recovery.ts

import { embedTexts, type EmbeddingConfig } from '../../packages/core/src/llm/embedding.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (cond) { passed++; return }
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}

const cfg: EmbeddingConfig = { provider: 'nvidia', model: 'test-embed', apiKey: 'k', baseUrl: 'https://mock.local/v1' }
const vec = (i: number) => [i, i + 1, i + 2]

/** 构造一个成功的 /embeddings 响应，返回顺序与 input 对应。 */
function okResponse(input: string[]): Response {
  return new Response(
    JSON.stringify({ data: input.map((_, i) => ({ embedding: vec(i) })) }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}
const input = (n: number) => Array.from({ length: n }, (_, i) => `文本${i}`)

try {
  // ── 1. 网络抖动一次：退避重试后成功 ────────────────────────────────
  {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      if (calls === 1) throw new TypeError('fetch failed') // 断网
      return okResponse(input(3))
    }) as typeof fetch
    const out = await embedTexts(cfg, input(3), 'query', undefined, undefined, {
      timeoutMs: 200, budgetMs: 3000, fetchImpl,
    })
    assert(out.length === 3, '网络抖动后恢复，拿到 3 条向量')
    assert(calls === 2, '恰好重试 1 次')
  }

  // ── 2. body 卡住（fetch 返回头但 json() 永不 resolve）：超时不挂起 ────
  {
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      // 每次调用新建 stream（重试不能复用同一个已锁住的 body）
      const hangingBody = new ReadableStream<Uint8Array>({ start() { /* 永不 enqueue/close：模拟 body 挂死 */ } })
      // 尊重调用方的 abort signal：abort 时 reject，模拟真实 fetch 行为
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        resolve(new Response(hangingBody, { status: 200, headers: { 'content-type': 'application/json' } }))
      })
    }) as typeof fetch
    const t0 = Date.now()
    let err = ''
    try {
      await embedTexts(cfg, input(4), 'query', undefined, undefined, {
        timeoutMs: 150, budgetMs: 2000, fetchImpl,
      })
    } catch (e) { err = (e as Error).message }
    const elapsed = Date.now() - t0
    assert(err.length > 0, 'body 卡住时报错而不是永久挂起')
    assert(/timeout|响应/i.test(err), `错误文案含 timeout 供 classifyTransient 判拆批：${err}`)
    assert(elapsed < 2000, `在预算内返回（实际 ${elapsed}ms），没有挂死`)
  }

  // ── 3. 一批 body 卡住 → 超时拆批，小批恢复 ─────────────────────────
  {
    let calls = 0
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      calls++
      const bodyText = (init?.body as string) ?? ''
      const n = JSON.parse(bodyText).input.length as number
      if (n >= 4) {
        // 大批：返回永不完成的 body，逼出超时→拆批
        const hanging = new ReadableStream<Uint8Array>({ start() {} })
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          resolve(new Response(hanging, { status: 200, headers: { 'content-type': 'application/json' } }))
        })
      }
      // 拆成的小批：正常返回
      const inputs = JSON.parse(bodyText).input as string[]
      return okResponse(inputs)
    }) as typeof fetch
    const notices: string[] = []
    const out = await embedTexts(cfg, input(6), 'query', undefined, (m) => notices.push(m), {
      timeoutMs: 120, budgetMs: 4000, fetchImpl,
    })
    assert(out.length === 6, '大批超时拆批后拿齐 6 条向量')
    assert(notices.some((n) => n.includes('拆成')), '留下拆批日志')
  }

  // ── 3b. fetch 阶段连接被中断（AbortError）→ 走 timeout 分类 → 拆批恢复 ──
  {
    let bigCalls = 0
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const bodyText = (init?.body as string) ?? ''
      const inputs = JSON.parse(bodyText).input as string[]
      if (inputs.length >= 4) {
        bigCalls++
        throw new DOMException('connection aborted', 'AbortError') // 连接被中断
      }
      return okResponse(inputs)
    }) as typeof fetch
    const notices: string[] = []
    const out = await embedTexts(cfg, input(6), 'query', undefined, (m) => notices.push(m), {
      timeoutMs: 150, budgetMs: 3000, fetchImpl,
    })
    assert(out.length === 6, '连接中断后拆批拿齐 6 条向量')
    assert(bigCalls >= 1, '大批确实被请求过（触发中断）')
    assert(notices.some((n) => n.includes('拆成')), '超时错误被判 timeout，触发拆批')
  }

  // ── 4. 总预算硬闸：连续超时到预算耗尽必须抛错退出 ────────────────────
  {
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const hanging = new ReadableStream<Uint8Array>({ start() {} })
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        resolve(new Response(hanging, { status: 200, headers: { 'content-type': 'application/json' } }))
      })
    }) as typeof fetch
    const t0 = Date.now()
    let err = ''
    try {
      await embedTexts(cfg, input(4), 'query', undefined, undefined, {
        timeoutMs: 100, budgetMs: 500, fetchImpl,
      })
    } catch (e) { err = (e as Error).message }
    assert(err.length > 0, '预算耗尽时抛错退出，不无限拆批')
    assert(Date.now() - t0 < 2000, '在总预算量级内退出')
  }

  console.log(`✓ embed-recovery ${passed} 项断言全过`)
} catch (e) {
  console.error(e)
  process.exitCode = 1
}
