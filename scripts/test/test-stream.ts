// 流式传输层单测（R66 Step 1）：
//   SSE 累积 / reasoning 分离 / [DONE] / 首包超时 / 空闲超时 / 总时限 / 非 2xx / 默认非流式回归。
//
// 全程只打本地 http 服务器（127.0.0.1），不碰外部 API，也不依赖任何模型 key。
// 三道时间闸的阈值都用 env 临时调小（streamLimits() 是调用时读 env，不是模块加载时读）。

import { createServer } from 'node:http'
import { chatDetailed, LLMError, type ChatResult, type StreamDelta } from '../../packages/core/src/llm/client.js'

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

/** 每个场景收到的请求体，用于断言 stream:true 真的发出去了 */
const bodies: Record<string, string> = {}

/** 给单测加一个兜底死线：真挂了就报失败，而不是让整个脚本卡住 */
async function withDeadline<T>(p: Promise<T>, ms = 6000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const deadline = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`测试死线 ${ms}ms`)), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([p, deadline])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 断言一次流式调用抛 LLM_TIMEOUT，且消息里带指定片段 */
async function expectTimeout(name: string, cfg: Parameters<typeof chatDetailed>[0], keyword: string): Promise<void> {
  try {
    await withDeadline(chatDetailed(cfg, [{ role: 'user', content: 'hi' }], { stream: true }))
    check(name, false, '没有抛错')
  } catch (e) {
    const err = e as LLMError
    check(name, err instanceof LLMError && err.code === 'LLM_TIMEOUT' && err.message.includes(keyword), {
      code: err.code,
      message: err.message,
    })
  }
}

async function main(): Promise<void> {
  const server = createServer((req, res) => {
    const scenario = (req.url ?? '').split('/')[1] ?? ''
    let raw = ''
    req.on('data', (c) => {
      raw += c
    })
    req.on('end', () => {
      bodies[scenario] = raw

      // ---- 非流式 / 错误响应：先于 SSE 头处理 ----
      if (scenario === 't6') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"error":"boom"}')
        return
      }
      if (scenario === 't8') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [{ message: { content: '普通返回' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 4 },
          }),
        )
        return
      }

      // ---- 其余都是 SSE ----
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const send = (o: unknown): void => {
        res.write(`data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`)
      }

      if (scenario === 't1') {
        send({ choices: [{ delta: { content: '你' } }] })
        send({ choices: [{ delta: { content: '好' } }] })
        send({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        })
        send('[DONE]')
        res.end()
        return
      }

      if (scenario === 't2') {
        send({ choices: [{ delta: { reasoning_content: '想' } }] })
        send({ choices: [{ delta: { reasoning_content: '一下' } }] })
        send({ choices: [{ delta: { content: '{"a":' } }] })
        send({ choices: [{ delta: { content: '1}' } }] })
        send({ choices: [{ delta: {}, finish_reason: 'stop' }] })
        send('[DONE]')
        res.end()
        return
      }

      if (scenario === 't3') {
        // 吐一个 chunk 就装死：专门验证 idle 闸（只在首块之后武装）
        send({ choices: [{ delta: { content: '半' } }] })
        return
      }

      if (scenario === 't4') {
        // 每 60ms 一个 chunk、永不结束：idle 不会响，只能靠 total 闸
        let n = 0
        const timer = setInterval(() => {
          send({ choices: [{ delta: { content: String(n++) } }] })
          if (n > 80) {
            clearInterval(timer)
            res.end()
          }
        }, 60)
        // 必须监听 res 的 close：req 的 'close' 在请求体读完就触发（此时响应还开着），
        // 会立刻把 interval 清掉、一个 chunk 都发不出去。
        res.on('close', () => clearInterval(timer))
        return
      }

      if (scenario === 't5') {
        // 只把响应头刷出去，正文一个字节都没有：验证 first_byte 闸
        res.flushHeaders()
        return
      }

      if (scenario === 't7') {
        // 有正文、有 [DONE]，但没有 finish_reason
        send({ choices: [{ delta: { content: 'x' } }] })
        send('[DONE]')
        res.end()
        return
      }

      if (scenario === 't9') {
        // 生成被砍：finish_reason=length，下游据此走 json-repair / 换模型
        send({ choices: [{ delta: { content: '半截' } }] })
        send({ choices: [{ delta: {}, finish_reason: 'length' }] })
        send('[DONE]')
        res.end()
        return
      }

      res.writeHead(404)
      res.end()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  const cfgOf = (s: string): Parameters<typeof chatDetailed>[0] => ({
    provider: 'nvidia',
    model: 'test-model',
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${port}/${s}`,
  })
  const msgs = [{ role: 'user' as const, content: 'hi' }]

  const saved = {
    total: process.env.LLM_STREAM_MAX_MS,
    idle: process.env.LLM_STREAM_IDLE_MS,
    first: process.env.LLM_STREAM_FIRST_BYTE_MS,
  }
  const setLimits = (total?: string, idle?: string, first?: string): void => {
    if (total === undefined) delete process.env.LLM_STREAM_MAX_MS
    else process.env.LLM_STREAM_MAX_MS = total
    if (idle === undefined) delete process.env.LLM_STREAM_IDLE_MS
    else process.env.LLM_STREAM_IDLE_MS = idle
    if (first === undefined) delete process.env.LLM_STREAM_FIRST_BYTE_MS
    else process.env.LLM_STREAM_FIRST_BYTE_MS = first
  }

  try {
    console.log('§1 正常流式：累积正文 / finish_reason / usage / stream:true')
    {
      setLimits()
      const deltas: StreamDelta[] = []
      const r: ChatResult = await withDeadline(
        chatDetailed(cfgOf('t1'), msgs, { stream: true, onDelta: (d) => deltas.push(d) }),
      )
      eq('1-1 正文按 chunk 累积', r.content, '你好')
      eq('1-2 finish_reason 透传', r.finish_reason, 'stop')
      eq('1-3 usage 从最后一块取到', r.usage, { prompt_tokens: 1, completion_tokens: 2 })
      eq('1-4 未截断', r.truncated, false)
      eq('1-5 onDelta 收到两段增量', deltas.map((d) => d.content), ['你', '好'])
      eq('1-6 请求体真的带了 stream:true', JSON.parse(bodies.t1 ?? '{}').stream, true)
    }

    console.log('§2 reasoning 与正文分离（推理模型的思维链不能混进 content）')
    {
      setLimits()
      const r = await withDeadline(chatDetailed(cfgOf('t2'), msgs, { stream: true, json: true }))
      eq('2-1 正文只含 JSON', r.content, '{"a":1}')
      eq('2-2 正文可解析', JSON.parse(r.content), { a: 1 })
      eq('2-3 reasoning 单独累积', r.reasoning, '想一下')
    }

    console.log('§3 空闲闸：首块之后装死 → LLM_TIMEOUT(idle)')
    {
      setLimits('5000', '200', '3000')
      await expectTimeout('3-1 连续无新内容触发超时', cfgOf('t3'), '流式输出中断')
    }

    console.log('§4 总时限闸：一直有零碎心跳但永不结束 → LLM_TIMEOUT(total)')
    {
      setLimits('350', '200', '200')
      await expectTimeout('4-1 整场超墙钟上限', cfgOf('t4'), '流式请求超过')
    }

    console.log('§5 首包闸：头到了但正文一个字节都没有 → LLM_TIMEOUT(first_byte)')
    {
      setLimits('5000', '5000', '200')
      await expectTimeout('5-1 迟迟没有首包触发超时', cfgOf('t5'), '流式输出无首包')
    }

    console.log('§6 非 2xx：报 LLM_REQUEST_FAILED 且带状态码')
    {
      setLimits()
      try {
        await withDeadline(chatDetailed(cfgOf('t6'), msgs, { stream: true }))
        check('6-1 500 应该抛错', false)
      } catch (e) {
        const err = e as LLMError
        eq('6-1 500 抛 LLM_REQUEST_FAILED', err.code, 'LLM_REQUEST_FAILED')
        eq('6-2 状态码带出来', err.detail.status, 500)
      }
    }

    console.log('§7 [DONE] 但没有 finish_reason：不伪造，finish 保持 null')
    {
      setLimits()
      const r = await withDeadline(chatDetailed(cfgOf('t7'), msgs, { stream: true }))
      eq('7-1 正文仍保留', r.content, 'x')
      eq('7-2 finish_reason 为 null', r.finish_reason, null)
      eq('7-3 不算截断', r.truncated, false)
    }

    console.log('§8 默认非流式路径不受影响')
    {
      setLimits()
      const r = await withDeadline(chatDetailed(cfgOf('t8'), msgs, {}))
      eq('8-1 普通 JSON 响应照常解析', r.content, '普通返回')
      eq('8-2 usage 照常', r.usage, { prompt_tokens: 3, completion_tokens: 4 })
      eq('8-3 请求体里没有 stream 字段', Object.prototype.hasOwnProperty.call(JSON.parse(bodies.t8 ?? '{}'), 'stream'), false)
    }

    console.log('§9 finish_reason=length → truncated（下游据此决定 repair / 换模型）')
    {
      setLimits()
      const r = await withDeadline(chatDetailed(cfgOf('t9'), msgs, { stream: true }))
      eq('9-1 标记为截断', r.truncated, true)
      eq('9-2 finish_reason 透传 length', r.finish_reason, 'length')
    }
  } finally {
    setLimits(saved.total, saved.idle, saved.first)
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  console.log('\n' + `${pass} passed, ${fail} failed`)
  if (fail) process.exit(1)
}

void main()
