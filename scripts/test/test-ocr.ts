// OCR 接入 L0 的回归测试（docs/15 §四 P4）
//
// 为什么不全跑真 OCR：318 页要半小时，跑不进测试循环。分两层：
//   §1–§5  假侧车（注入 ocrRunner）——测「合并 / 失败分层 / 断点续跑 / 缓存」这些会静默出错的地方
//   §6     真引擎冒烟——只在目标书存在时跑 1 页，对拍「确实认出了字」
//
// 每条断言都要能红（变异测试见 scripts/mutate-ocr.mjs）：
//   · 把 source 写成 'text_layer' → §2 红
//   · 把 failed_pages 写成 [] → §3 红
//   · 把 ocrSkipped 写死 false（失败也写缓存）→ §4 红
//   · 去掉 uncached 过滤（改回 targets.slice(0, cap)）→ §5 红

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 与 apps/server/src/index.ts 一致：从项目根 .env 取 AKG_OCR_PYTHON，
// 否则直接 `node scripts/test-ocr.ts` 会落到「没有 rapidocr 的 python」上。
try {
  process.loadEnvFile(join(process.cwd(), '.env'))
} catch {
  // 没有 .env 也能跑：§6 会按探测结果跳过或失败，§1–§5 用假侧车不依赖引擎
}

import { OcrError, ocrPdf, type OcrResult, type OcrRunner } from '../../packages/core/src/ingest/ocr.js'
import { parseFile, type ParseOptions } from '../../packages/core/src/ingest/parse.js'

let pass = 0
let fail = 0
const failures: string[] = []

function ok(cond: unknown, label: string): void {
  if (cond) {
    pass++
  } else {
    fail++
    failures.push(label)
    console.log(`  ✗ ${label}`)
  }
}

function eq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  ok(a === b, `${label}（期望 ${b}，实际 ${a}）`)
}

const work = mkdtempSync(join(tmpdir(), 'akg-ocr-'))
const parseCache = join(work, 'parse')
const ocrCache = join(work, 'ocr')

/**
 * 造一份「1 页文本层 + N 页纯图片」的 PDF，当扫描件夹具。
 *
 * 必须带一页文本：`parseFile` 对「全文 0 字符」是直接抛 EMPTY_DOCUMENT 的（空产出=失败），
 * 纯图片夹具在 ocr=off / 引擎缺失这两条路上根本走不到断言。真实考卷也长这样——
 * 前几页文本层、后面全是扫描图。
 */
function makeMixedPdf(path: string, imagePages: number): void {
  const code = [
    'import sys',
    'from pypdf import PdfWriter',
    'from pypdf.generic import DecodedStreamObject, NameObject, DictionaryObject',
    `w = PdfWriter()`,
    `p = w.add_blank_page(width=595, height=842)`,
    // 正文要 > 80 字符，否则会被判 'empty'（SCAN_PAGE_CHAR_THRESHOLD）
    `txt = "TEXT LAYER PAGE ONE. " * 12`,
    `s = DecodedStreamObject(); s.set_data(b"BT /F1 12 Tf 40 780 Td (" + txt.encode("ascii") + b") Tj ET")`,
    `p[NameObject("/Contents")] = w._add_object(s)`,
    `f = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})`,
    `p[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): w._add_object(f)})})`,
    'from PIL import Image, ImageDraw',
    'imgs = []',
    `for i in range(${imagePages}):`,
    '    im = Image.new("RGB", (600, 800), "white")',
    '    d = ImageDraw.Draw(im)',
    '    d.rectangle([40, 40, 560, 760], outline="black")',
    '    imgs.append(im)',
    // 中间文件放同目录：Windows 上 "/tmp/x" 会被解析成盘符相对路径
    `tmp = r"${path.replace(/\\/g, '/')}.imgs.pdf"`,
    'imgs[0].save(tmp, save_all=True, append_images=imgs[1:])',
    'from pypdf import PdfReader',
    'w.append(PdfReader(tmp))',
    `w.write(r"${path.replace(/\\/g, '/')}")`,
  ].join('\n')
  // 用系统 python（有 pypdf + Pillow 即可，不需要 rapidocr）
  const py = process.env.AKG_FIXTURE_PYTHON ?? process.env.AKG_OCR_PYTHON ?? 'python'
  execFileSync(py, ['-c', code], { stdio: 'pipe' })
}

/** 假侧车：按 pages 返回可预期的文本，并像真侧车一样写页级缓存。 */
function fakeRunner(seen: number[][]): OcrRunner {
  return async (_file, opts) => {
    seen.push([...(opts.pages ?? [])])
    const cacheDir = opts.cacheDir
    const pages = (opts.pages ?? []).map((p) => {
      const text = `第 ${p} 页的 OCR 正文。测试用。`
      const page = { page: p, text, chars: text.length, lines: 1, conf: 0.92, images: 1, ms: 5, warnings: [] as string[] }
      if (cacheDir) {
        mkdirSync(cacheDir, { recursive: true })
        writeFileSync(join(cacheDir, `p${String(p).padStart(4, '0')}.json`), JSON.stringify(page), 'utf8')
      }
      return page
    })
    return {
      engine: 'fake/1.0',
      image_scale: 2,
      pages,
      pages_done: pages.length,
      pages_failed: 0,
      ms: 42,
      pages_cached: 0,
    } satisfies OcrResult
  }
}

async function main(): Promise<void> {
  // ---------------- §1 夹具本身确实是「文本页 + 扫描页」 ----------------
  console.log('§1 夹具：1 页文本层 + 3 页纯图片，后者判为 vision')
  const scan3 = join(work, 'mixed4.pdf')
  makeMixedPdf(scan3, 3)
  {
    const doc = await parseFile(scan3, { cacheDir: parseCache, ocr: 'off', ocrCacheDir: join(ocrCache, 'off') })
    eq(doc.pages.length, 4, '共 4 页')
    eq(
      doc.pages.map((p) => p.source),
      ['text_layer', 'vision', 'vision', 'vision'],
      '第 1 页文本层、后 3 页 vision',
    )
    eq(doc.scan_pages, [2, 3, 4], 'scan_pages = 2,3,4')
    ok(doc.pages.slice(1).every((p) => p.images > 0), '扫描页都统计到图片')
    ok(doc.warnings.some((w) => w.includes('仍无文字')), '警告里说明还有页没文字')
  }

  // ---------------- §2 合并：OCR 文本进 pages / markdown ----------------
  console.log('§2 ocr=auto 把扫描页换成 OCR 文本')
  const seen: number[][] = []
  {
    const doc = await parseFile(scan3, {
      cacheDir: parseCache,
      ocrCacheDir: join(ocrCache, 'merge'),
      ocr: 'auto',
      ocrRunner: fakeRunner(seen),
    })
    eq(
      doc.pages.map((p) => p.source),
      ['text_layer', 'ocr', 'ocr', 'ocr'],
      '文本页不动，扫描页 source 改为 ocr',
    )
    eq(doc.scan_pages, [], 'scan_pages 清空（不再需要视觉解析）')
    eq(doc.pages[0]?.text.includes('TEXT LAYER'), true, '文本页原文未被覆盖')
    ok(doc.pages.slice(1).every((p) => p.char_count === p.text.length && p.char_count > 0), 'char_count 随文本更新')
    ok(doc.pages.slice(1).every((p) => p.ocr_conf === 0.92), '带上 ocr_conf')
    ok(doc.markdown.includes('第 3 页的 OCR 正文'), 'markdown 含 OCR 文本')
    ok(doc.markdown.includes('<!-- page 3 -->'), '页码注释保留')
    ok(doc.ocr?.engine === 'fake/1.0', '记录引擎')
    eq(doc.ocr?.pages, [2, 3, 4], 'ocr.pages 列出成功页')
    eq(doc.ocr?.failed_pages, [], '无失败页')
    eq(seen, [[2, 3, 4]], '一次调用只传待 OCR 的扫描页，不重跑文本页')
    ok(doc.warnings.some((w) => w.includes('经 OCR 转文本')), '警告提示 OCR 会认错字形')
  }

  // ---------------- §3 单页失败不静默、也不让整篇失败 ----------------
  console.log('§3 某页 OCR 为空 → 该页保持 vision + 带原因')
  {
    const runner: OcrRunner = async (_f, opts) => {
      const pages = (opts.pages ?? []).map((p) =>
        p === 3
          ? { page: p, text: '', chars: 0, lines: 0, conf: 0, images: 1, ms: 3, warnings: ['页内没有可解码的位图'] }
          : { page: p, text: `p${p}`, chars: 2, lines: 1, conf: 0.9, images: 1, ms: 3, warnings: [] },
      )
      return { engine: 'fake/1.0', image_scale: 2, pages, pages_done: 2, pages_failed: 1, ms: 9 }
    }
    const doc = await parseFile(scan3, {
      // 独立缓存目录：解析缓存按内容 hash 命中，与 §2 共用会直接返回上一节的结果
      cacheDir: join(work, 'parse-fail'),
      ocrCacheDir: join(ocrCache, 'partial-fail'),
      ocr: 'auto',
      ocrRunner: runner,
    })
    eq(
      doc.pages.map((p) => p.source),
      ['text_layer', 'ocr', 'vision', 'ocr'],
      '只有第 3 页留在 vision',
    )
    eq(doc.scan_pages, [3], 'scan_pages 只留失败页')
    eq(doc.ocr?.failed_pages, [3], 'failed_pages 记录第 3 页')
    ok(doc.pages[1]?.warning === undefined, '成功页没有 warning')
    ok(
      doc.pages[2]?.warning?.includes('页内没有可解码的位图') === true,
      `失败页 warning 带出侧车原因（实际 ${doc.pages[2]?.warning}）`,
    )
    ok(doc.warnings.some((w) => w.includes('OCR 未能取到文字的页：3')), '顶层警告列出失败页')
  }

  // ---------------- §4 引擎缺失：降级 + 不写解析缓存 ----------------
  console.log('§4 引擎缺失 → 降级并留 warning，且不写解析缓存')
  {
    const cacheDir = join(work, 'parse-noengine')
    const doc = await parseFile(scan3, {
      cacheDir,
      ocrCacheDir: join(ocrCache, 'noengine'),
      ocr: 'auto',
      ocrRunner: async () => {
        throw new OcrError('没有可用的 python OCR 环境', 'ENGINE_MISSING')
      },
    })
    eq(
      doc.pages.map((p) => p.source),
      ['text_layer', 'vision', 'vision', 'vision'],
      '页面保持 vision',
    )
    eq(doc.scan_pages, [2, 3, 4], 'scan_pages 仍全部待解析')
    ok(
      doc.pages[1]?.warning?.includes('OCR 未执行') === true,
      `页 warning 说明 OCR 未执行（实际 ${doc.pages[1]?.warning}）`,
    )
    ok(doc.ocr === undefined, '不伪造 ocr 元信息')
    ok(!existsSync(join(cacheDir, `${doc.content_hash}.json`)), '未写解析缓存（否则修好引擎也读不到）')
  }

  // ---------------- §5 页数上限 + 断点续跑 ----------------
  console.log('§5 ocr_max_pages 分批：已缓存的页不再重跑，续批从没跑过的页开始')
  {
    const seen2: number[][] = []
    const cacheDir = join(work, 'parse-resume')
    const runner = fakeRunner(seen2)
    const base: ParseOptions = { cacheDir, ocrCacheDir: join(ocrCache, 'resume'), ocr: 'auto', ocrMaxPages: 1, ocrRunner: runner }

    const d1 = await parseFile(scan3, base)
    eq(seen2[0], [2], '第 1 次只跑第 1 个扫描页')
    eq(d1.ocr?.pages, [2], 'ocr.pages=[2]')
    eq(d1.ocr?.skipped_pages, [3, 4], 'skipped_pages=[3,4]')
    eq(d1.scan_pages, [3, 4], 'scan_pages 剩 3,4')
    ok(d1.warnings.some((w) => w.includes('未 OCR')), '警告说明还有页没跑')

    const d2 = await parseFile(scan3, base)
    eq(seen2[1], [2, 3], '第 2 次带上已缓存的 2、新跑 3')
    eq(d2.ocr?.pages, [2, 3], '两次结果合并（不是只留本次）')
    eq(d2.ocr?.skipped_pages, [4], '只剩 4 未跑')
    eq(d2.pages.map((p) => p.source), ['text_layer', 'ocr', 'ocr', 'vision'], '前两个扫描页已转文本')

    const d3 = await parseFile(scan3, base)
    eq(seen2[2], [2, 3, 4], '第 3 次跑完')
    eq(d3.scan_pages, [], '全部完成')

    // 全部完成后解析缓存可命中：runner 不应再被调用
    const before = seen2.length
    const d4 = await parseFile(scan3, base)
    eq(seen2.length, before, '缓存命中后不再调用侧车')
    eq(d4.pages.map((p) => p.source), ['text_layer', 'ocr', 'ocr', 'ocr'], '命中缓存仍是 OCR 文本')
  }

  // ---------------- §6 真引擎冒烟（目标书存在时才跑） ----------------
  console.log('§6 真侧车冒烟（有目标书才跑）')
  const realBook = 'D:/work/learning/计网/2027年计算机网络考研复习指导.pdf'
  if (existsSync(realBook)) {
    const res = await ocrPdf(realBook, { pages: [3], cacheDir: join(ocrCache, 'real'), timeoutMs: 180_000 })
    const p3 = res.pages[0]
    ok(res.engine.startsWith('rapidocr'), `引擎为 rapidocr（实际 ${res.engine}）`)
    // 版本号是要露给用户看的（warnings 里带引擎名），不能是 '?' / 'unknown'
    ok(
      /^rapidocr-onnxruntime\/\d+\.\d+/.test(res.engine),
      `引擎带真实版本号（实际 ${res.engine}）`,
    )
    ok((p3?.chars ?? 0) > 200, `第 3 页识别出正文（${p3?.chars} 字）`)
    ok(p3?.text.includes('计算机网络') === true, '第 3 页文本含「计算机网络」')
    ok((p3?.conf ?? 0) > 0.8, `置信度 > 0.8（${p3?.conf}）`)
    // 第二次必须命中页缓存（不再真跑）
    const cached = await ocrPdf(realBook, { pages: [3], cacheDir: join(ocrCache, 'real'), timeoutMs: 180_000 })
    ok(cached.pages[0]?.cached === true, '页级缓存命中')
    eq(cached.pages[0]?.text, p3?.text, '缓存文本一致')
  } else {
    console.log('  （跳过：目标书不存在）')
  }

  rmSync(work, { recursive: true, force: true })
  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail) {
    console.log(failures.map((f) => ` - ${f}`).join('\n'))
    process.exit(1)
  }
}

await main()
