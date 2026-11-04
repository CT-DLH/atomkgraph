// 浏览器可执行文件探测：PDF 导出与图表渲染（mermaid）都要用无头 Chrome。
//
// 单独成模块，是为了避免 `pdf-export-service` 与 `diagram-service` 互相 import
// 形成环（diagram 需要 findBrowser，pdf 需要 DiagramService）。

import { existsSync } from 'node:fs'

/** 浏览器探测顺序：环境变量优先，其次系统常见安装位置。 */
export function chromeCandidates(): string[] {
  const env = [
    process.env.AKG_CHROME_PATH,
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
  ].filter((x): x is string => Boolean(x && x.trim()))
  const win = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ]
  const posix = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  return [...env, ...win, ...posix]
}

/** 找一个能用的浏览器；找不到就抛**明确**的错，不要留给 puppeteer 报一句天书。 */
export function findBrowser(explicit?: string): string {
  const list = explicit ? [explicit, ...chromeCandidates()] : chromeCandidates()
  for (const p of list) {
    try {
      if (existsSync(p)) return p
    } catch {
      /* 权限问题当作不存在 */
    }
  }
  throw new Error(
    '找不到可用的 Chrome / Edge。设 AKG_CHROME_PATH 指向浏览器可执行文件，或用 --chrome 传入。',
  )
}