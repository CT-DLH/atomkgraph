// 版本探测：给「index.html 长缓存」兜住更新能力。
//
// 要解决什么问题
// ──────────────
// 为了让手机浏览器在「电脑后端关掉」后还能冷启动（重新打开网址），
// index.html 必须允许长缓存（实测见 scripts/android/probe-offline-policy.ts：
// no-cache 断网打不开；长 max-age 能打开）。
//
// 但 index.html 是入口，URL 必须稳定、**无法带 hash**。它一旦被钉住，
// 新版 assets 就永远不会被引用 —— 用户被锁死在旧版本（同样实测过，
// 见 scripts/android/probe-cache-freshness.ts）。
//
// 解决办法：换 URL 就是换缓存键
// ────────────────────────────
// 页面启动时用一个**不受缓存影响**的小请求问后端：「当前前端是哪个版本？」
// 如果和自己这份不同，就跳到 `/?akgv=新版本`。
// 这个新 URL 没有缓存条目，浏览器必须回源 → 拿到新 index.html → 引用新 assets。
//
// 版本号怎么定义（关键：两端必须用同一个定义）
// ────────────────────────────────────────
// 版本号 = 这一版 index.html **实际引用的 assets 文件名**，排序后拼接。
//
// 为什么不用「源码哈希 + 构建期注入」：那样前后端各算一套，稍有不一致就会
// 「每次打开都判为新版本」→ 每个会话白刷一次。用 assets 文件名则两端天然同源：
//   · 后端读 index.html 文本，正则提取
//   · 前端读 DOM 里真实的 <script>/<link>，同样正则提取
// 同一个文件算出来的字符串逐字节相同，不需要哈希，也不需要 crypto ——
// 这点很重要：`crypto.subtle` 在局域网 IP 下同样因非安全上下文而不可用。
//
// 离线时必须完全静默
// ──────────────────
// 探测失败（后端关着）就什么也不做 —— 那正是我们想要的「用缓存继续用」。

const RELOAD_KEY = 'akg-version-reload'

interface VersionInfo {
  version?: string
}

/** 从一组 URL 里提取 assets 引用指纹（与 server/web.ts 用同一规则）。 */
export function versionFromRefs(refs: Iterable<string>): string {
  const hits: string[] = []
  for (const ref of refs) {
    const m = /\/assets\/[^"'?#]+\.(?:js|css)/.exec(ref)
    if (m) hits.push(m[0])
  }
  return hits.sort().join('|')
}

/**
 * 当前页面这份代码的版本号。
 *
 * 直接问 DOM「你加载了哪些 assets」—— 这就是这一版前端的真实身份，
 * 与后端从 index.html 文本里抠出来的完全一致。
 */
export function currentVersion(): string {
  const refs: string[] = []
  for (const s of Array.from(document.querySelectorAll<HTMLScriptElement>('script[src]'))) {
    refs.push(s.getAttribute('src') ?? '')
  }
  for (const l of Array.from(document.querySelectorAll<HTMLLinkElement>('link[href]'))) {
    refs.push(l.getAttribute('href') ?? '')
  }
  const v = versionFromRefs(refs)
  // 开发模式（Vite 直接给 ES 模块，没有 /assets/ 指纹）：返回空串表示「不参与探测」
  return v
}

/**
 * 向后端问一次版本，必要时刷新到新版本。
 *
 * 只在启动时调用一次。任何异常都吞掉：这是「锦上添花」的能力，
 * 绝不能因为它让页面起不来。
 */
export async function checkVersionAndReload(): Promise<void> {
  const mine = currentVersion()
  // 开发环境 / 无指纹：不探测（否则每次热更新都跳一次）
  if (!mine) return

  // 防死循环：如果刚才已经因为版本跳过，且版本仍然对不上（例如部署不完整），
  // 不要再刷。用 sessionStorage 记一次。
  try {
    if (sessionStorage.getItem(RELOAD_KEY) === mine) return
  } catch {
    /* 隐私模式禁用 storage：不探测，宁可慢一点也不能刷屏 */
    return
  }

  let remote: string | undefined
  try {
    const res = await fetch('/api/version', {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    })
    if (!res.ok) return
    const info = (await res.json()) as VersionInfo
    remote = info.version
  } catch {
    // 后端不在：正是离线场景，静默退出
    return
  }

  if (!remote || remote === mine) return

  try {
    sessionStorage.setItem(RELOAD_KEY, mine)
  } catch {
    /* 记不住就不跳，避免死循环 */
    return
  }

  // 换 URL = 换缓存键，绕过被长缓存钉住的旧 index.html
  const url = new URL(window.location.href)
  url.searchParams.set('akgv', remote)
  window.location.replace(url.toString())
}
