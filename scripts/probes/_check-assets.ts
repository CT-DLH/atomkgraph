import { readFileSync, existsSync } from 'node:fs'
import { collectSectionFigures } from '../../packages/core/src/ingest/knowledge-figures.js'
const md = readFileSync('scripts/output/jw-ch3/ch3.clean.v4.md', 'utf8')
const figs = collectSectionFigures(md)
const urls = [...new Set(figs.map(f => f.url))]
const missing = urls.filter(u => {
  const name = u.split('/').pop()!
  return !existsSync('apps/server/data/assets/' + name)
})
console.log(`清洗稿图片引用 ${figs.length} 处 / ${urls.length} 个唯一文件`)
console.log(`图床缺失 ${missing.length} 个`)
if (missing.length) console.log(missing.slice(0,10).join('\n'))
