// OCR 的 HTTP 层验证：真实上传 → 解析 → 断言。
//
// 存在理由（项目既有教训）：**service 单测全绿 ≠ HTTP 正确**。参数在路由层被静默丢掉
// 过好几次（copy_from / sort_order / references），OCR 这层同样有 `ocr` / `ocr_max_pages`
// 两个新参数要过桥，必须用真 HTTP 打一遍。
//
// 前置：后端已在 3939 跑起来（且 .env 里 AKG_OCR_PYTHON 指向装了 rapidocr 的 python）。
// 用法：node scripts/verify-ocr-api.mjs [pdf路径]

import { readFileSync, existsSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

const BASE = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const PDF = process.argv[2] ?? 'D:/work/learning/哈工大期末试题汇总_files/按科目整理/数学类_微积分与工数/2022春微积分期末.pdf'

let pass = 0
let fail = 0
const failures = []

function ok(cond, label) {
  if (cond) pass++
  else {
    fail++
    failures.push(label)
    console.log(`  ✗ ${label}`)
  }
}

function eq(actual, expected, label) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), `${label}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

async function upload(ocrMode, extra = {}) {
  const buf = readFileSync(PDF)
  const fd = new FormData()
  fd.append('file', new Blob([buf]), basename(PDF))
  fd.append('ocr', ocrMode)
  for (const [k, v] of Object.entries(extra)) fd.append(k, String(v))
  const t0 = Date.now()
  const res = await fetch(`${BASE}/api/ingest/parse`, { method: 'POST', body: fd })
  const ms = Date.now() - t0
  const json = await res.json().catch(() => null)
  return { status: res.status, json, ms }
}

async function main() {
  if (!existsSync(PDF)) {
    console.log(`跳过：找不到测试卷 ${PDF}`)
    process.exit(0)
  }

  // 清掉这份文件的解析缓存 + 页级缓存，让断言从「干净状态」出发。
  // 不清的话 ocr=off 会命中上一轮「已 OCR」的解析缓存 → scan_pages=0，
  // 断言看起来像「参数没生效」，其实是缓存语义（off 不主动丢已有结果）。
  const hash = createHash('sha256').update(readFileSync(PDF)).digest('hex')
  rmSync(join('.cache', 'parse', `${hash}.json`), { force: true })
  rmSync(join('.cache', 'ocr', hash.slice(0, 16)), { recursive: true, force: true })

  // §1 引擎状态
  const st = await (await fetch(`${BASE}/api/ingest/ocr-status`)).json()
  ok(st.available === true, `引擎可用（实际 ${JSON.stringify(st)}）`)
  ok(typeof st.python === 'string' && st.python.length > 0, '报告了实际使用的 python')
  ok(typeof st.script === 'string' && st.script.endsWith('ocr_pdf.py'), '报告了侧车脚本路径')

  // §2 ocr=off：扫描页必须留着（证明这个参数真的过桥了）
  const off = await upload('off')
  eq(off.status, 200, 'ocr=off 返回 200')
  const offDoc = off.json?.document
  ok(Array.isArray(offDoc?.scan_pages) && offDoc.scan_pages.length > 0, `off 时仍有扫描页（实际 ${offDoc?.scan_pages?.length}）`)
  ok(offDoc?.ocr === undefined, 'off 时不产生 ocr 元信息')
  ok(offDoc?.pages?.filter((p) => p.source === 'ocr').length === 0, 'off 时没有 source=ocr 的页')
  const offChars = offDoc?.markdown?.length ?? 0

  // §3 ocr=auto：同一份文件，扫描页变成文本
  const on = await upload('auto')
  eq(on.status, 200, 'ocr=auto 返回 200')
  const onDoc = on.json?.document
  const ocrPages = (onDoc?.pages ?? []).filter((p) => p.source === 'ocr').map((p) => p.page)
  ok(ocrPages.length > 0, `有页被 OCR 转成文本（${ocrPages.join(',')}）`)
  ok(onDoc?.ocr?.engine?.startsWith('rapidocr'), `引擎名写进结果（${onDoc?.ocr?.engine}）`)
  eq(onDoc?.ocr?.pages, ocrPages, 'ocr.pages 与实际转换的页一致')
  ok((onDoc?.markdown?.length ?? 0) > offChars, `OCR 后正文变长（${offChars} → ${onDoc?.markdown?.length}）`)
  ok(
    (onDoc?.pages ?? []).filter((p) => p.source === 'ocr').every((p) => p.text.length > 10),
    '每个 OCR 页都有实质文本',
  )
  ok((onDoc?.warnings ?? []).some((w) => w.includes('OCR')), '警告里说明做过 OCR')
  const token = on.json?.token
  ok(typeof token === 'string' && /^[0-9a-f]{64}$/.test(token ?? ''), '返回 content_hash token')

  // §4 重复上传：全部页级缓存命中，不再真跑（时间显著变短）
  const again = await upload('auto')
  eq(again.status, 200, '重复上传 200')
  eq(
    (again.json?.document?.pages ?? []).filter((p) => p.source === 'ocr').map((p) => p.page),
    ocrPages,
    '重复上传结果一致（幂等）',
  )
  ok(again.ms < Math.max(3000, on.ms * 0.6), `第二次明显更快（${on.ms}ms → ${again.ms}ms）`)

  // §5 token 能被 extract 读到（L0→L1 的交接没断）
  const ex = await fetch(`${BASE}/api/ingest/extract`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, mode: 'paper' }),
  })
  const exJson = await ex.json().catch(() => null)
  ok(ex.status === 200 || ex.status === 502 || ex.status === 400, `extract 不 500（实际 ${ex.status}）`)
  ok(ex.status !== 404, `token 仍可读（404=缓存丢，实际 ${ex.status} ${exJson?.code ?? ''}）`)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail) {
    console.log(failures.map((f) => ` - ${f}`).join('\n'))
    process.exit(1)
  }
}

await main()
