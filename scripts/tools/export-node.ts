// 知识节点子树导出 CLI（markdown / pdf）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/export-node.ts \
//     --id kn_xxx [--format md|pdf] [--out 文件] \
//     [--questions inline|appendix] [--answers inline|appendix|exclude] \
//     [--no-refs] [--frontmatter] [--anchors] [--max-depth N] [--db 路径] \
//     [--page-break-depth N|none] [--toc-depth N|none] [--landscape] \
//     [--keep-duplicate-questions] [--html 调试用.html] [--chrome 路径]
//
// 默认：题目随节点、答案附题后、带参考文献、不带 frontmatter/锚点（与历史行为一致）。
// `--format pdf` 时默认按一级节分页、目录收到二级、同一道题只出一次。
// 只读，不写库。

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { ExportService, type ExportOptions } from '../../packages/core/src/services/export-service.js'
import {
  PdfExportService,
  type PdfExportOptions,
} from '../../packages/core/src/services/pdf-export-service.js'

function flagOn(argv: string[], name: string): boolean | undefined {
  if (argv.includes(`--no-${name}`)) return false
  if (argv.includes(`--${name}`)) return true
  return undefined
}

/** 数字参数：`none` / `all` 视为「不限」，缺省返回 undefined。 */
function numOrNull(argv: string[], name: string): number | null | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  const raw = argv[i + 1]
  if (raw === undefined) return undefined
  if (raw === 'none' || raw === 'all') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

function buildOptions(argv: string[]): PdfExportOptions {
  const pick = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const opts: PdfExportOptions = {}
  const ql = pick('questions')
  if (ql === 'inline' || ql === 'appendix') opts.questions = ql
  const al = pick('answers')
  if (al === 'inline' || al === 'appendix' || al === 'exclude') opts.answers = al
  const refs = flagOn(argv, 'refs')
  if (refs !== undefined) opts.refs = refs
  const fm = flagOn(argv, 'frontmatter')
  if (fm !== undefined) opts.frontmatter = fm
  const an = flagOn(argv, 'anchors')
  if (an !== undefined) opts.anchors = an
  const md = pick('max-depth')
  if (md !== undefined) opts.maxDepth = Number(md)
  const pbd = numOrNull(argv, 'page-break-depth')
  if (pbd !== undefined) opts.pageBreakDepth = pbd
  const tcd = numOrNull(argv, 'toc-depth')
  if (tcd !== undefined) opts.tocDepth = tcd
  if (argv.includes('--landscape')) opts.landscape = true
  if (argv.includes('--keep-duplicate-questions')) opts.dedupeQuestions = false
  const title = pick('title')
  if (title) opts.title = title
  const chrome = pick('chrome')
  if (chrome) opts.chromePath = chrome
  return opts
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const pick = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const id = pick('id')
  const usage =
    '用法：--id <knowledge_id> [--format md|pdf] [--out 文件] [--questions inline|appendix] ' +
    '[--answers inline|appendix|exclude] [--no-refs] [--frontmatter] [--anchors] [--max-depth N] ' +
    '[--page-break-depth N|none] [--toc-depth N|none] [--landscape] [--keep-duplicate-questions] ' +
    '[--html 调试.html] [--chrome 路径] [--db 路径]'
  if (!id) {
    console.error(usage)
    process.exit(2)
  }

  const opts = buildOptions(argv)
  const format = (pick('format') ?? 'md').toLowerCase()
  const dbPath = pick('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db')
  const db = openDatabase(dbPath)
  const out = pick('out')

  try {
    if (format === 'md' || format === 'markdown') {
      const mdText = new ExportService(db).exportTreeMarkdown(id, opts as ExportOptions)
      if (!mdText) {
        console.error(`节点不存在或已删除：${id}`)
        process.exitCode = 1
        return
      }
      if (out) {
        writeFileSync(out, mdText, 'utf8')
        console.log(`已写出 ${mdText.length} 字 → ${out}`)
      } else {
        console.log(mdText)
      }
      return
    }

    if (format !== 'pdf') {
      console.error(`不支持的 --format：${format}（可选 md / pdf）`)
      process.exitCode = 2
      return
    }

    const svc = new PdfExportService(db)
    const htmlPath = pick('html')
    if (!out && !htmlPath) {
      console.error('--format pdf 需要 --out 指定输出文件（--html 可单独导出 HTML）')
      process.exitCode = 2
      return
    }
    if (htmlPath) {
      const built = await svc.buildHtml(id, opts)
      if (!built) {
        console.error(`节点不存在或已删除：${id}`)
        process.exitCode = 1
        return
      }
      writeFileSync(htmlPath, built.html, 'utf8')
      console.log(`已写出 HTML ${built.html.length} 字 → ${htmlPath}`)
    }
    if (!out) return

    const res = await svc.exportPdf(id, opts)
    if (!res) {
      console.error(`节点不存在或已删除：${id}`)
      process.exitCode = 1
      return
    }
    writeFileSync(out, res.pdf)
    const s = res.stats
    console.log(
      `已写出 PDF ${(res.pdf.length / 1024).toFixed(0)} KB → ${out}\n` +
        `  节点 ${s.nodes} · 题 ${s.questions}（输出 ${s.questionsRendered}，一题多挂去重 ${s.questionsSkipped}）· ` +
        `标题 ${s.headings}\n  浏览器 ${res.chrome}`,
    )
    if (s.mathWarnings > 0) {
      console.warn(
        `  提示：${s.mathWarnings} 处公式不符合 LaTeX 规范（多半是公式里直接写了中文，` +
          `应包在 \\text{} 里）。已按容错模式渲染，排版可能不够漂亮。`,
      )
    }
  } finally {
    closeDatabase()
  }
}

main().catch((e: unknown) => {
  console.error(`导出失败：${(e as Error).message}`)
  process.exitCode = 1
})
