// OCR 测试的变异验证：注入 4 个缺陷，确认 scripts/test-ocr.ts 会红。
//
// 不红的断言等于没有断言。这里的 4 个变异各自对应一条「会静默出错」的路径：
//   M1 source 不改成 'ocr'     → 扫描页被当成文本层，下游不知道这是 OCR 文本（不可信）
//   M2 failed_pages 恒空       → 前端看不到哪几页没认出来
//   M3 引擎缺失也写解析缓存    → 修好引擎后仍读旧缓存，永远不 OCR
//   M4 上限不跳过已缓存页      → 每次都从第 1 页重跑，永远推进不到第 N 页
//
// 用法：node scripts/mutate-ocr.mjs

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const TARGET = 'packages/core/src/ingest/parse.ts'
const original = readFileSync(TARGET, 'utf8')

// 仓库文件是 CRLF：正则一律用 \r?\n，否则静默不匹配（变异「成功」但根本没改）
const mutations = [
  {
    name: 'M1 source 不标成 ocr',
    from: /page\.source = 'ocr'/,
    to: "page.source = 'text_layer'",
    expect: '§2',
  },
  {
    name: 'M2 failed_pages 恒空',
    from: /failed_pages: failed,/,
    to: 'failed_pages: [],',
    expect: '§3',
  },
  {
    name: 'M3 引擎缺失也写解析缓存',
    from: /if \(opts\.useCache !== false && !ocrSkipped\)/,
    to: 'if (opts.useCache !== false)',
    expect: '§4',
  },
  {
    name: 'M4 上限不跳过已缓存页',
    from: /const uncached = targets\.filter\(\(p\) => !existsSync\(pageCacheFile\(ocrCacheDir, p\)\)\)/,
    to: 'const uncached = targets',
    expect: '§5',
  },
]

function runTests() {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-ocr.ts'], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, AKG_OCR_PYTHON: process.env.AKG_OCR_PYTHON ?? 'D:/Install/conda/python.exe' },
      timeout: 600_000,
    })
    return { code: 0, out }
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

let bad = 0
for (const m of mutations) {
  const hit = original.match(m.from)
  if (!hit) {
    console.log(`✗ ${m.name}：正则没匹配上（文件可能已改，正则需同步）`)
    bad++
    continue
  }
  writeFileSync(TARGET, original.replace(m.from, m.to), 'utf8')
  const r = runTests()
  writeFileSync(TARGET, original, 'utf8')
  const red = r.code !== 0
  const sectionHit = r.out.includes(m.expect) || /✗/.test(r.out)
  console.log(`${red ? '✓' : '✗'} ${m.name} → ${red ? '测试变红' : '**仍然全绿（断言没咬住）**'}${red ? `（${m.expect} 命中=${sectionHit}）` : ''}`)
  if (!red) bad++
}

// 收尾自查：确认恢复的是原文件
if (readFileSync(TARGET, 'utf8') !== original) {
  console.log('✗ 恢复后与原文不一致！')
  bad++
} else {
  console.log('✓ 已恢复原文件')
}

console.log(bad === 0 ? '\n全部变异都被抓住' : `\n${bad} 个变异未被抓住`)
process.exit(bad === 0 ? 0 : 1)
