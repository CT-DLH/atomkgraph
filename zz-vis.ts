import { join } from 'node:path'
try {
  process.loadEnvFile(join(process.cwd(), '.env'))
} catch {
  console.log('no .env')
}
import { visionStatus, visionOcr } from './packages/core/src/ingest/vision-ocr.js'

const st = await visionStatus()
console.log('视觉状态:', JSON.stringify(st))
if (!st.available) process.exit(0)

const t0 = Date.now()
const r = await visionOcr('D:/work/learning/计网/2027年计算机网络考研复习指导.pdf', {
  pages: [22],
  dpi: 200,
  force: true,
  timeoutMs: 180000,
})
for (const p of r.pages) {
  console.log('--- page', p.page, p.chars, '字', p.ms + 'ms', '| 警告:', p.warnings.join(','))
  console.log(p.text)
}
console.log('总耗时', ((Date.now() - t0) / 1000).toFixed(1) + 's')
