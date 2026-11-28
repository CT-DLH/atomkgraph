/**
 * 多 key 轮转：把「N 个 key」变成「N 个可用并发位」。
 *
 * ## 为什么需要它
 *
 * 智谱的并发额度是**按 key 计**的，实测每个 key 同时只允许 1 个请求在飞
 * （第 2 个 1 秒内返回 429 / 错误码 1302「您的账户已达到速率限制」）。
 * 这意味着调 `concurrency` 参数毫无意义——服务端按 key 卡，不按进程卡。
 *
 * 唯一有效的加速方式就是多申请 key，每个 key 配一个「并发位」。
 * 3 个 key ≈ 3 倍吞吐（实测 2 个 key 提速 1.69 倍，未完全线性
 * 是因为图片渲染和缓存写入也占时间）。
 *
 * ## 用法
 *
 * ```ts
 * const pool = createKeyPool(['k1', 'k2', 'k3'])
 * // 每个 worker 循环领取，池子自动保证同一 key 不重叠
 * await Promise.all([1,2,3].map(() => worker()))
 * async function worker() {
 *   for (;;) {
 *     const page = queue.shift()
 *     if (!page) return
 *     await pool.withKey(async (key) => doWork(key, page))
 *   }
 * }
 * ```
 *
 * ## 为什么不按「轮流取 key」实现
 *
 * 简单的轮询（round-robin）在多 worker 场景下会撞车：两个 worker 可能同时被分到
 * 同一个 key（比如 key 数不整除 worker 数时）。这里改成**取空闲 key**：
 * 有 key 空着立刻给，全忙就排队。这样调用方不需要关心 key 的数量和顺序。
 */

export interface KeyPool {
  /** 借一个空闲 key 执行 fn，结束后自动归还 */
  withKey<T>(fn: (key: string, index: number) => Promise<T>): Promise<T>
  /** 当前可用 key 数 */
  readonly size: number
  /** 累计每个 key 被使用的次数（调试用） */
  stats(): Array<{ index: number; uses: number }>
}

export function createKeyPool(keys: string[]): KeyPool {
  const uniq = [...new Set(keys.filter((k) => k.trim()))]
  if (!uniq.length) {
    throw new Error('key 池为空：没有可用的 API key（检查环境变量命名）')
  }

  const idle: number[] = uniq.map((_, i) => i)
  const waiters: Array<(i: number) => void> = []
  const uses = new Array<number>(uniq.length).fill(0)

  const acquire = (): Promise<number> => {
    const free = idle.pop()
    if (free !== undefined) return Promise.resolve(free)
    // 全忙 → 排队等别人归还。这里必须排队而不是「随便挑一个」，
    // 否则就退化成会撞车的轮询
    return new Promise<number>((resolve) => waiters.push(resolve))
  }

  const release = (i: number): void => {
    const next = waiters.shift()
    if (next) {
      // 直接交给等待者，不经过 idle，避免中间被别的 acquire 抢走
      next(i)
      return
    }
    idle.push(i)
  }

  return {
    // 只有 getter：同时写 `size: uniq.length` 和 `get size()` 是重复定义，TS2300。
    // 用 getter 是因为 keys 可能在使用中变化，快照值会过期。
    get size() {
      return uniq.length
    },
    async withKey<T>(fn: (key: string, index: number) => Promise<T>): Promise<T> {
      const i = await acquire()
      uses[i]!++
      try {
        return await fn(uniq[i]!, i)
      } finally {
        // 必须 finally：fn 抛错时也要归还，否则池子会越跑越少直到卡死
        release(i)
      }
    },
    stats() {
      return uses.map((n, index) => ({ index, uses: n }))
    },
  }
}
