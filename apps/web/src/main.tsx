import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { getInitialTheme, applyTheme } from './theme.js'
import './styles.css'
import 'katex/dist/katex.min.css'

// 渲染前应用主题，避免闪烁
applyTheme(getInitialTheme())

const el = document.getElementById('root')
if (!el) throw new Error('缺少 #root 挂载点')

createRoot(el).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
