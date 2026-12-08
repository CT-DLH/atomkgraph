import { openDatabase } from '../../packages/core/src/db/connection.js'
import { PdfExportService } from '../../packages/core/src/services/pdf-export-service.js'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT_ID = 'kn_8e0356a5301843be'
const DOWNLOAD_DIR = join(process.cwd(), 'apps', 'server', 'downloads')

async function main() {
  if (!existsSync(DOWNLOAD_DIR)) {
    mkdirSync(DOWNLOAD_DIR, { recursive: true })
  }

  const dbPath = join(process.cwd(), 'apps', 'server', 'data', 'atomkgraph.db')
  const db = await openDatabase(dbPath)
  const svc = new PdfExportService(db, {
    chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  })

  const result = await svc.exportPdf(ROOT_ID, {
    title: '网络层',
    subtitle: '计算机网络 - 知识图谱导出',
    pageBreakDepth: 1,
    tocDepth: 2,
    dedupeQuestions: true,
    landscape: false,
    printBackground: true,
  })

  const outPath = join(DOWNLOAD_DIR, `${result.title}.pdf`)
  writeFileSync(outPath, result.pdf)

  console.log('PDF 已导出:', outPath)
  console.log('节点数:', result.stats.nodes)
  console.log('题目数:', result.stats.questions)
  console.log('已渲染题目:', result.stats.questionsRendered)
  console.log('跳过重复题目:', result.stats.questionsSkipped)
  console.log('标题数:', result.stats.headings)
  console.log('使用浏览器:', result.chrome)

  await db.close()
}

main().catch((err) => {
  console.error('导出失败:', err)
  process.exit(1)
})
