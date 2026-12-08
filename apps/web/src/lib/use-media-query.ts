import { useEffect, useState } from 'react'

/**
 * 订阅一条 CSS media query 的匹配状态。
 *
 * 为什么需要它，而不是纯 CSS：
 * 窄屏下「左侧导航收成浮层」这件事，光靠 CSS 只能把侧栏移出屏幕，
 * **移出去之后没有任何入口再把它拉回来**——用户会卡在一个没有导航的页面里。
 * 所以必须有个按钮，而按钮的显示/隐藏取决于当前是否窄屏，这个判断在 JS 里。
 *
 * SSR 安全：初始值用 `false`，等 effect 里再读真实值。
 * 本项目是纯客户端渲染（Vite SPA），首帧读真实值反而会造成 hydration 不一致的隐患；
 * 而与 CSS 的显隐配合后，`false` 的初始值最多让按钮晚一帧出现，不会闪烁错位。
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false
    return window.matchMedia(query).matches
  })

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia(query)
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches)
    // 挂载时同步一次：首帧 useState 之后窗口可能已经改过尺寸
    setMatches(mq.matches)
    if (mq.addEventListener) {
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }
    // 老 WebView（Android 5/6 的内核）没有 addEventListener，退回已废弃的 addListener
    mq.addListener(onChange)
    return () => mq.removeListener(onChange)
  }, [query])

  return matches
}

/** 与 styles.css 里 @media (max-width: 767px) 的断点保持一致。 */
export const NARROW_QUERY = '(max-width: 767px)'
