// 主题管理：浅色 / 暗黑。持久化到 localStorage，首次跟随系统偏好。
// 实现：在 <html> 上设 data-theme 属性，CSS 变量随之切换（见 styles.css）。

export type Theme = 'light' | 'dark'

const STORAGE_KEY = 'akg-theme'

/** 读取初始主题：localStorage 优先，否则跟随系统 prefers-color-scheme。 */
export function getInitialTheme(): Theme {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    /* localStorage 不可用时忽略 */
  }
  return typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

/** 应用主题（写 html 属性 + 持久化）。 */
export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme)
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    /* 忽略持久化失败 */
  }
}
