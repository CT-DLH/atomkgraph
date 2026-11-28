// 变异测试：验证 test-vision-clean.ts 的断言真会红。
// 运行：node scripts/mutate-vision-clean.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const CLEAN = 'packages/core/src/ingest/vision-clean.ts'
const PARSE = 'packages/core/src/ingest/parse.ts'

/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const CASES = [
  {
    // 模型常给 markdown 围栏，不剥会把 ``` 带进知识库正文
    name: 'M1 不剥代码围栏',
    file: CLEAN,
    from: '  if (fence?.[1]) s = fence[1].trim()',
    to: '  void 0',
    expect: '1-1',
  },
  {
    // 失败页静默变空 = 少一页却没有任何痕迹
    name: 'M2 失败页不留占位',
    file: CLEAN,
    from: '  const content = p.markdown?.trim() || `<!-- 第 ${p.page} 页清洗失败：${p.failed ?? \'未知原因\'} -->`',
    to: "  const content = p.markdown?.trim() || ''",
    expect: '2-3',
  },
  {
    // 没有 page 标记的普通 md 被清空
    name: 'M3 无页标记时丢正文',
    file: PARSE,
    from: "  if (marks.length === 0) return [{ page: 1, text: text.trim() }]",
    to: "  if (marks.length === 0) return [{ page: 1, text: '' }]",
    expect: '3-5',
  },
  {
    // 不读页缓存：371 页每次重跑都重新付费
    name: 'M4 不读页缓存',
    file: CLEAN,
    from: '    if (!opts.force) {\n      const hit = await readCleanCache(cacheDir, p.page, ctx)',
    to: '    if (false) {\n      const hit = await readCleanCache(cacheDir, p.page, ctx)',
    expect: '4-6',
  },
  {
    // 换模型仍复用旧缓存：改了清洗规则却「没生效」，且无任何报错
    name: 'M5 缓存不校验模型',
    file: CLEAN,
    from: '    if (raw?.model !== ctx.model || raw?.dpi !== ctx.dpi || raw?.v !== CLEAN_VERSION || raw?.file !== ctx.file) return null',
    to: '    if (raw?.dpi !== ctx.dpi || raw?.v !== CLEAN_VERSION || raw?.file !== ctx.file) return null',
    expect: '4-8',
  },
  {
    // 单页失败不记账：统计行一切正常，实际少了一整页
    name: 'M6 单页失败不记账',
    file: CLEAN,
    from: '        out.set(item.page, { page: item.page, failed: msg })',
    to: "        out.set(item.page, { page: item.page, markdown: '' })",
    expect: '4-9',
  },
  {
    // bbox 不校验范围：模型偶发的 1200 会换算到页面外，裁出空白或整页
    name: 'M7 bbox 不校验范围与倒置',
    file: CLEAN,
    from: '    if (b.some((v) => v < 0 || v > 1000) || b[2]! <= b[0]! || b[3]! <= b[1]!) {',
    to: '    if (false) { // MUTANT',
    expect: '5-1',
  },
  {
    // 图注只往前找 1 行：模型在图注与 bbox 之间插一个空行就丢掉图注
    name: 'M8 图注不容忍空行',
    file: CLEAN,
    from: '    for (let j = i - 1; j >= 0 && j >= i - 3; j--) {',
    to: '    for (let j = i - 1; j >= 0 && j >= i - 1; j--) { // MUTANT',
    expect: '5-3',
  },
  {
    // 不把 bbox 注释换成图片链接：图裁了却没进正文，下游一题都看不到
    name: 'M9 图片链接不插回正文',
    file: CLEAN,
    from: '    .map((l, i) => replace.get(i) ?? l)',
    to: '    .map((l) => l) // MUTANT',
    expect: '5-7',
  },
  {
    // 提示词变了却不升版本：旧页缓存把新规则挡在门外，表现是「改完没效果」
    name: 'M10 提示词改了不升缓存版本',
    file: CLEAN,
    from: 'export const CLEAN_VERSION = 4',
    to: 'export const CLEAN_VERSION = 3 // MUTANT',
    expect: '5-10',
  },
  {
    // 帧格式不点名：模型把 MAC/PPP 帧继续当图裁（实测踩过）
    name: 'M19 帧格式不再点名排表',
    file: CLEAN,
    from: '   **帧格式 / 报文格式**（HDLC、以太网 MAC、802.11、802.1Q、PPP、IP 首部这类「字段＋字节数」图）',
    to: '   **复杂版面**（HDLC、以太网 MAC、802.11、802.1Q、PPP、IP 首部这类「字段＋字节数」图）',
    expect: '5-13',
  },
  {
    // 表格能写进 md 却还留图：搜不到、改不了，还得人眼复核
    name: 'M15 表格型编号图又变回留图',
    file: CLEAN,
    from: '8. 图：**只有 Markdown 表达不出来的内容才留图**——',
    to: '8. 图：**所有插图与表格都要留图**——',
    expect: '5-12',
  },
  {
    // 只重洗几页却不合并旧页： --pages 110 会把整章覆盖成 1 页
    name: 'M16 局部重洗不合并旧产物',
    file: CLEAN,
    from: '  if (opts.mergeInto) {',
    to: '  if (false && opts.mergeInto) { // MUTANT',
    expect: '6-1',
  },
  {
    // 重洗失败时不沿用旧正文：一次超时就把整页内容抹掉
    name: 'M17 重洗失败不留旧正文',
    file: CLEAN,
    from: '      } else if (!cur.markdown?.trim() && cur.failed) {',
    to: '      } else if (false) { // MUTANT',
    expect: '6-6',
  },
  {
    // 没有 page 标记也硬合并：整篇被当成第 1 页，其余页静默消失
    name: 'M18 无页标记也合并',
    file: CLEAN,
    from: '    if (!/<!--\\s*page\\s+\\d+\\s*-->/.test(prevText)) {',
    to: '    if (false) { // MUTANT',
    expect: '6-9',
  },
  {
    // 提示词改回像素坐标：模型不知道渲染 dpi，给像素值必错
    name: 'M11 提示词改回像素坐标',
    file: CLEAN,
    from: '   四个数用 0–1000 归一化整数，页面左上角是 (0,0)、右下角是 (1000,1000)，',
    to: '   四个数用像素坐标 // MUTANT，页面左上角是 (0,0)、右下角是 (1000,1000)，',
    expect: '5-11',
  },
  {
    name: 'M12 缓存不校验 reasoning 档位',
    file: CLEAN,
    from: "    if ((raw.effort ?? 'default') !== ctx.effort) return null",
    to: '    if (false) return null',
    expect: '4-19',
  },
  {
    name: 'M14 不回报逐页进度',
    file: CLEAN,
    from: '    opts.onProgress?.({ ...info, done, total })',
    to: '    void 0',
    expect: '4-22',
  },
  {
    name: 'M13 头部不标 low 档',
    file: CLEAN,
    from: "    (meta.effort && meta.effort !== 'default' ? ` · reasoning=${meta.effort}` : '') +",
    to: "    '' +",
    expect: '2-6',
  },
]

function runTest() {
  try {
    return execFileSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/test-vision-clean.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    return `${e.stdout ?? ''}\n${e.stderr ?? ''}`
  }
}

let good = 0
let bad = 0
for (const c of CASES) {
  const orig = readFileSync(c.file, 'utf8')
  if (!orig.includes(c.from)) {
    console.log(`✗ ${c.name}：变异点没匹配上（实现改了？）`)
    bad++
    continue
  }
  let res
  try {
    writeFileSync(c.file, orig.replace(c.from, c.to), 'utf8')
    res = runTest()
  } finally {
    writeFileSync(c.file, orig, 'utf8')
  }
  const line = res.split('\n').find((l) => l.includes('✗'))
  if (line && line.includes(c.expect)) {
    console.log(`✓ ${c.name} → 变红（${line.trim().slice(0, 70)}）`)
    good++
  } else {
    console.log(`✗ ${c.name} → 没变红${line ? `（先红的是 ${line.trim().slice(0, 60)}）` : '（测试全过）'}`)
    bad++
  }
}
console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
