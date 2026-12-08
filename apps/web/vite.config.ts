import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// 开发时把 /api 代理到 server，避免 CORS；生产可换 Nginx 反代
//
// 注：前端版本号**不需要**构建时注入。它由「index.html 实际引用的 assets
// 文件名」现场算出（见 src/lib/version-check.ts），与后端 /api/version
// 用同一规则，两端天然一致。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3939',
    },
  },
})
