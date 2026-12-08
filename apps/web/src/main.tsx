import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { getInitialTheme, applyTheme } from './theme.js'
import { checkVersionAndReload } from './lib/version-check.js'
import './styles.css'
import 'katex/dist/katex.min.css'

// 渲染前应用主题，避免闪烁
applyTheme(getInitialTheme())

// 版本探测：index.html 允许长缓存（为了断网也能打开），
// 所以更新要靠这里主动发现「后端已经是新版本」并换 URL 刷新。
// 它内部吞掉所有异常 —— 离线时静默，绝不阻塞渲染。
void checkVersionAndReload()

const el = document.getElementById('root')
if (!el) throw new Error('缺少 #root 挂载点')

createRoot(el).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
