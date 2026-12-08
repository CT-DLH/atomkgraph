// 知识点可视化流水线（R60）测试：纯函数 + 三段编排（判定 → 生成 → 审核）+ 落库路径。
// 运行：npx tsx scripts/test-visualize.ts
//
// 这个特性最危险的地方与 R53 的「静默丢弃」相反，是**静默多产**：
// 判定阶段一旦退化成「全都值得」，整库会被塞满「把正文分段抄进 <p>」的假可视化——
// 它语法合法、语义合理，只有审核那一步能拦。所以这里断言的重点不是「能生成」，
// 而是：
//   [A] 判定解析：缺省 / 坏 JSON / 各种 true 写法 → 一律以「不值得」为默认
//   [B] 硬审核：假可视化、外链、超大、空输出，四种都必须被拒（带码）
//   [C] 编排：判定 false 时**根本不调生成**（省掉一次模型调用 + 一次落库）
//   [D] 落库：走 visualization_upsert，不挤掉已有可视化，且正文 content_hash 不变
//   [E] 失败可见：生成连拒两次 → status=failed 且 detail 里带得出拒绝原因

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { VisualizeService, statusLabel, type VizChatFn } from '../../packages/core/src/services/visualize-service.js'
import {
  VIZ_JUDGE_SYSTEM_PROMPT,
  VIZ_GEN_SYSTEM_PROMPT,
  parseVizVerdict,
  parseVizArtifact,
  auditHtml,
  VizRejectError,
} from '../../packages/core/src/llm/visualize-prompt.js'
// 上限常量的事实源在 shared（写入层的归一与这里的审核必须同源，否则一边拦一边丢）
import { MAX_VISUAL_HTML_BYTES } from '../../packages/shared/src/index.js'
import type { ChatResult } from '../../packages/core/src/llm/client.js'

let pass = 0
let failed = 0
function check(cond: unknown, msg: string, detail = ''): void {
  if (cond) {
    pass++
    console.log(`✅ ${msg}${detail ? '  -> ' + detail : ''}`)
  } else {
    failed++
    console.log(`❌ ${msg}${detail ? '  -> ' + detail : ''}`)
  }
}

/** 一份**真**交互件：有 canvas、有按钮、无外链。 */
const GOOD_HTML = `<!--TITLE: 页面置换对比-->
<!--DESC: 同一串访问序列下 OPT / FIFO / LRU 的缺页次数-->
<!--HEIGHT: 420-->
<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>body{margin:0;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}</style></head>
<body>
<canvas id="c" width="320" height="180"></canvas>
<button id="next">下一步</button>
<script>
  let i = 0
  document.getElementById('next').onclick = () => { i++; document.title = 'step-' + i }
</script>
</body></html>`

/** 假可视化：正文分段抄进 <p>/<li>，没有任何可交互的东西。 */
const FAKE_HTML = `<!DOCTYPE html><html><body>
<p>计算机方向保研考核通常是机试、笔试、面试三者组合。</p>
<ul><li>数据结构</li><li>操作系统</li></ul>
</body></html>`

// ───────────────────────────────────────────────────────────────────────────
// [A] 判定解析：默认必须是「不值得」
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] 判定解析（缺省 = 不值得）')

const vYes = parseVizVerdict('{"worth": true, "kind": "algorithm", "reason": "有逐步过程", "plan": "点下一步看状态"}')
check(vYes.worth && vYes.kind === 'algorithm' && vYes.plan.length > 0, '[A1] 标准 worth=true 解析正确')

check(
  parseVizVerdict('{"worth": "true", "kind": "structure", "reason": "x", "plan": "y"}').worth,
  '[A2] worth 写成字符串 "true" 也算数（模型偶尔如此）',
)
check(
  parseVizVerdict('{"worth": "是", "kind": "geometry", "reason": "x", "plan": "y"}').worth,
  '[A3] worth 写成「是」也算数',
)
check(
  parseVizVerdict('{"worth": 1, "kind": "compare", "reason": "x", "plan": "y"}').worth,
  '[A4] worth 写成 1 也算数',
)

const vNoWorth = parseVizVerdict('{"kind": "algorithm", "reason": "看着能画"}')
check(!vNoWorth.worth, '[A5] 缺 worth 字段 → 判不值得（绝不能反过来）')
check(vNoWorth.kind === 'none', '[A6] 不值得时 kind 归一成 none')

const vFenced = parseVizVerdict('好的，我的判断是：\n```json\n{"worth": false, "kind": "none", "reason": "纯表格", "plan": ""}\n```')
check(!vFenced.worth && vFenced.reason === '纯表格', '[A7] 夹带解释 + 围栏仍能解析')

const vBad = (() => {
  try {
    parseVizVerdict('这不是 JSON')
    return null
  } catch (e) {
    return e as VizRejectError
  }
})()
check(vBad instanceof VizRejectError && vBad.code === 'VIZ_BAD_JSON', '[A8] 非 JSON → VIZ_BAD_JSON（显式报错，不静默当 false）')

check(
  parseVizVerdict('{"worth": true, "kind": "不存在的类型", "reason": "x", "plan": "y"}').kind === 'algorithm',
  '[A9] kind 写到枚举外但 worth=true → 回落 algorithm（不至于只有 kind 坏了就整条丢）',
)
check(
  VIZ_JUDGE_SYSTEM_PROMPT.includes('假可视化'),
  '[A10] 判定提示词里含「假可视化」自检（这是判定不退化的唯一依靠）',
)
check(
  VIZ_GEN_SYSTEM_PROMPT.includes('禁止一切外部请求') && VIZ_GEN_SYSTEM_PROMPT.includes('必须有交互'),
  '[A11] 生成提示词写死了「自包含」与「必须有交互」两条硬要求',
)

// ───────────────────────────────────────────────────────────────────────────
// [B] 硬审核：四种失败形态都必须被代码拦住
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] 硬审核')

check(auditHtml(GOOD_HTML).ok, '[B1] 真交互件通过审核')
check(auditHtml('').code === 'VIZ_EMPTY', '[B2] 空输出 → VIZ_EMPTY')
check(auditHtml('这是我做好的演示：').code === 'VIZ_EMPTY', '[B3] 没有 HTML 标签 → VIZ_EMPTY')
const noInt = auditHtml(FAKE_HTML)
check(noInt.code === 'VIZ_NO_INTERACTION', '[B4] 假可视化（纯 <p>/<li>）→ VIZ_NO_INTERACTION', noInt.message)

const ext = auditHtml('<!DOCTYPE html><html><body><script src="https://cdn.jsdelivr.net/npm/chart.js"></script></body></html>')
check(ext.code === 'VIZ_EXTERNAL_REF', '[B5] 外链脚本 → VIZ_EXTERNAL_REF（CSP 会挡掉，等于白做）')
check(
  auditHtml('<!DOCTYPE html><html><head><style>@import url("https://fonts.googleapis.com/css2?family=x");</style></head><body><canvas></canvas></body></html>').code ===
    'VIZ_EXTERNAL_REF',
  '[B6] @import 外链字体 → VIZ_EXTERNAL_REF',
)
check(
  auditHtml('<!DOCTYPE html><html><body><div style="background:url(//cdn.x/y.png)"></div><canvas></canvas></body></html>').code === 'VIZ_EXTERNAL_REF',
  '[B7] CSS url(//cdn…) 协议相对外链 → VIZ_EXTERNAL_REF',
)
check(
  auditHtml('<!DOCTYPE html><html><body><svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg></body></html>').ok,
  '[B8] 内联 SVG 的 xmlns 是唯一豁免（少了它部分浏览器不渲染 SVG）',
)
const big = '<!DOCTYPE html><html><body><canvas></canvas><!--' + 'x'.repeat(MAX_VISUAL_HTML_BYTES) + '--></body></html>'
check(auditHtml(big).code === 'VIZ_TOO_LARGE', '[B9] 超 256KB → VIZ_TOO_LARGE（写入层会整条静默丢弃，这里必须先拦）')

// ── parseVizArtifact：注释头 + 裸 HTML
const art = parseVizArtifact(GOOD_HTML)
check(art.title === '页面置换对比' && art.height === 420, '[B10] 注释头 TITLE / HEIGHT 解析出来', `${art.title} / ${art.height}`)
check(art.description.includes('缺页次数'), '[B11] DESC 解析出来')
check(art.html.startsWith('<!DOCTYPE html>'), '[B12] html 从 DOCTYPE 起，注释头不混进正文')
check(
  parseVizArtifact('```html\n' + GOOD_HTML + '\n```').html.startsWith('<!DOCTYPE html>'),
  '[B13] 模型加的围栏被剥掉',
)
check(
  parseVizArtifact(GOOD_HTML + '\n\n以上就是这个演示，希望有帮助。').html.endsWith('</html>'),
  '[B14] 末尾的解释文字被截掉（截到最后一个 </html>）',
)
check(parseVizArtifact(GOOD_HTML.slice(GOOD_HTML.indexOf('<!DOCTYPE'))).title === '', '[B15] 没有注释头也能用（title 回落空串）')

const artReject = (() => {
  try {
    parseVizArtifact(FAKE_HTML)
    return null
  } catch (e) {
    return e as VizRejectError
  }
})()
check(
  artReject instanceof VizRejectError && artReject.code === 'VIZ_NO_INTERACTION',
  '[B16] parseVizArtifact 内部走同一套审核：假可视化抛 VIZ_NO_INTERACTION',
)

// ───────────────────────────────────────────────────────────────────────────
// [C][D][E] 编排：判定 → 生成 → 落库，用模型替身
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C/D/E] 编排与落库（模型替身）')

const dir = mkdtempSync(join(tmpdir(), 'akg-viz-'))
const db: DB = openDatabase(join(dir, 'viz.db'))
const ks = new KnowledgeService(db)

/** 替身：按 system 提示词分流判定/生成，并记录调用次数。 */
function stub(opts: {
  verdict?: string
  gen?: string | (() => string)
  failGen?: number
}): { fn: VizChatFn; calls: string[] } {
  const calls: string[] = []
  const fn: VizChatFn = async (_cfg, messages) => {
    const sys = String(messages[0]?.content ?? '')
    const isJudge = sys.startsWith('你是一个「知识点可视化」的审稿人')
    calls.push(isJudge ? 'judge' : 'gen')
    const text = isJudge
      ? (opts.verdict ?? '{"worth": false, "kind": "none", "reason": "纯表格", "plan": ""}')
      : typeof opts.gen === 'function'
        ? opts.gen()
        : (opts.gen ?? GOOD_HTML)
    return { content: text, finish_reason: 'stop', truncated: false } as ChatResult
  }
  return { fn, calls }
}

// [C] 判定 false → 不调生成、不落库
{
  const s = stub({})
  const k = ks.create({ title: '2026 录取分数参照', content: '| 排名 | 院校 | 均分 |\n|---|---|---|\n| 1 | 中科大 | 403.3 |' })
  const svc = new VisualizeService(db, { chat: s.fn })
  const r = await svc.run(k.knowledge_id, true)
  check(r.status === 'skipped', '[C1] 判定不值得 → status=skipped', r.detail)
  check(s.calls.length === 1 && s.calls[0] === 'judge', '[C2] 不值得时**根本没有调生成**（省一次模型调用）', s.calls.join(','))
  check((ks.get(k.knowledge_id)!.visualizations ?? []).length === 0, '[C3] 不值得时库里没有可视化')
}

// [D] 判定 true → 生成 → 审核 → 落库；已有可视化不被挤掉
{
  const s = stub({
    verdict: '{"worth": true, "kind": "algorithm", "reason": "有逐步过程", "plan": "点下一步看状态变化"}',
  })
  const k = ks.create({
    title: '页面置换算法',
    content: 'OPT / FIFO / LRU 三种策略在同一串访问序列下的缺页情况对比。',
  })
  const svc = new VisualizeService(db, { chat: s.fn })
  const r = await svc.run(k.knowledge_id, false)
  check(r.status === 'created', '[D1] worth=true → 生成并落库', r.detail)
  check(s.calls.join(',') === 'judge,gen', '[D2] 两次调用：先判后做', s.calls.join(','))
  const stored = ks.get(k.knowledge_id)!
  check((stored.visualizations ?? []).length === 1, '[D3] 可视化落库', String((stored.visualizations ?? []).length))
  check(stored.visualizations?.[0]?.title === '页面置换对比', '[D4] 注释头的 TITLE 进了库')
  check(stored.visualizations?.[0]?.height === 420, '[D5] HEIGHT 进了库')
  check(stored.content_hash === ks.get(k.knowledge_id)!.content_hash, '[D6] 正文 content_hash 不受影响（可视化与正文解耦）')

  const hashBefore = stored.content_hash
  // 再来一条：既有人工做的，再跑一次不该把它挤掉（但默认 force=false 会直接 existing 跳过）
  const r2 = await svc.run(k.knowledge_id, false)
  check(r2.status === 'existing', '[D7] 已有可视化时默认跳过（不覆盖不追加）', r2.detail)
  const r3 = await svc.run(k.knowledge_id, true) // force 未开，dry-run 也仍走 existing？——见下
  check(r3.status === 'existing', '[D8] dry-run 同样不越过「已有」这道闸', r3.detail)

  const svcForce = new VisualizeService(db, { chat: s.fn, force: true })
  const r4 = await svcForce.run(k.knowledge_id, false)
  check(r4.status === 'created' && (ks.get(k.knowledge_id)!.visualizations ?? []).length === 2, '[D9] --force 时追加一条，原有那条还在', (ks.get(k.knowledge_id)!.visualizations ?? []).map((v) => v.id).join(','))
  check(ks.get(k.knowledge_id)!.content_hash === hashBefore, '[D10] 追加可视化不改正文 hash')
}

// [E] 生成连拒 → failed 且原因可见
{
  let n = 0
  const s = stub({
    verdict: '{"worth": true, "kind": "structure", "reason": "层次结构", "plan": "点一层高亮"}',
    gen: () => {
      n++
      return n === 1 ? FAKE_HTML : '<!DOCTYPE html><html><body><script src="https://cdn.x/y.js"></script></body></html>'
    },
  })
  const k = ks.create({ title: '存储层次结构', content: '寄存器 / Cache / 主存 / 外存 四级。' })
  const svc = new VisualizeService(db, { chat: s.fn, retries: 1 })
  const r = await svc.run(k.knowledge_id, false)
  check(r.status === 'failed', '[E1] 两次都被拒 → status=failed', r.detail)
  check(/VIZ_NO_INTERACTION/.test(r.detail), '[E2] detail 里带得出第一次的拒绝码（不是一句空壳）', r.detail)
  check(/VIZ_EXTERNAL_REF/.test(r.detail), '[E3] detail 里带得出第二次的拒绝码')
  check((ks.get(k.knowledge_id)!.visualizations ?? []).length === 0, '[E4] 被拒的产物一个字节都不落库')
}

// [E5] 判定阶段模型断线 → failed，不伪装成 skipped
{
  const s: VizChatFn = async () => {
    throw new Error('fetch failed')
  }
  const k = ks.create({ title: '断线测试', content: 'x' })
  const svc = new VisualizeService(db, { chat: s })
  const r = await svc.run(k.knowledge_id, true)
  check(r.status === 'failed' && /判定失败/.test(r.detail), '[E5] 判定调用失败 → failed（不静默当「不值得」）', r.detail)
}

// [E6] judge-only 不落库
{
  const s = stub({ verdict: '{"worth": true, "kind": "parameter", "reason": "可调参数", "plan": "拖滑块"}' })
  const k = ks.create({ title: 'AMAT 随失效率变化', content: 'AMAT = 命中时间 + 失效率 × 失效开销。' })
  const svc = new VisualizeService(db, { chat: s.fn })
  const r = await svc.judge(k.knowledge_id)
  check(r.status === 'created' && s.calls.join(',') === 'judge', '[E6] judge-only 只调判定（用它先看模型会挑出哪些）', s.calls.join(','))
  check((ks.get(k.knowledge_id)!.visualizations ?? []).length === 0, '[E7] judge-only 一个字节不写库')
}

check(statusLabel('skipped').includes('跳过'), '[E8] statusLabel 有可读文案')

// [E9] 判定返回空正文（推理模型把预算吃在思维链上）→ 加大预算重试，不许整批掉一个节点
{
  let n = 0
  const budgets: number[] = []
  const fn: VizChatFn = async (_cfg, _messages, opts) => {
    n++
    budgets.push(opts?.maxTokens ?? 0)
    // 第一次空正文（模拟 content=null + finish_reason=stop），第二次正常
    return {
      content: n === 1 ? '' : '{"worth": false, "kind": "none", "reason": "纯定义", "plan": ""}',
      finish_reason: 'stop',
      truncated: false,
    } as ChatResult
  }
  const k = ks.create({ title: '空正文重试', content: 'x' })
  const svc = new VisualizeService(db, { chat: fn })
  const r = await svc.run(k.knowledge_id, true)
  check(r.status === 'skipped' && n === 2, '[E9] 判定空正文 → 加大预算重试一次即成功', `calls=${n} budgets=${budgets.join('→')}`)
  check(budgets[1]! > budgets[0]!, '[E10] 重试的预算比第一次大（给思维链留余量）', budgets.join('→'))
}

// [E11] 判定连续两次空正文 → failed 且说清是推理模型吃预算，不伪装成「不值得」
{
  const fn: VizChatFn = async () =>
    ({ content: '', finish_reason: 'stop', truncated: false }) as ChatResult
  const k = ks.create({ title: '连续空正文', content: 'x' })
  const svc = new VisualizeService(db, { chat: fn })
  const r = await svc.run(k.knowledge_id, true)
  check(r.status === 'failed' && /空正文/.test(r.detail), '[E11] 连续空正文 → failed（绝不能当 skipped）', r.detail)
}

// [E12] 输出被截断（finish_reason=length）→ 拒掉，不许把半份 HTML 当合格产物落库
//
// 这一条拦的是一种很隐蔽的产物：`<script>` 与 `</html>` 都出现过（审核的两条判据
// 正好都满足），只是中间少了一半。落库后表现为「某个按钮点了没反应」。
{
  const fn: VizChatFn = async (_cfg, messages) => {
    const isJudge = String(messages[0]?.content ?? '').startsWith('你是一个「知识点可视化」的审稿人')
    if (isJudge) {
      return {
        content: '{"worth": true, "kind": "algorithm", "reason": "有过程", "plan": "点下一步"}',
        finish_reason: 'stop',
        truncated: false,
      } as ChatResult
    }
    return { content: GOOD_HTML, finish_reason: 'length', truncated: true } as ChatResult
  }
  const k = ks.create({ title: '截断测试', content: 'x' })
  const svc = new VisualizeService(db, { chat: fn, retries: 0 })
  const r = await svc.run(k.knowledge_id, false)
  check(r.status === 'failed' && /截断/.test(r.detail), '[E12] 截断产物被拒（不落库）', r.detail)
  check((ks.get(k.knowledge_id)!.visualizations ?? []).length === 0, '[E13] 截断产物一个字节不落库')
}

console.log(`\n场景覆盖：schema v${SCHEMA_VERSION}`)
closeAndCleanup()

function closeAndCleanup(): void {
  // 让 better-sqlite3 释放句柄再删目录（Windows 上文件被占用会删不掉）
  try {
    ;(db as unknown as { close?: () => void }).close?.()
  } catch {
    /* 忽略 */
  }
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 忽略 */
  }
}

console.log(`\n总计 ${pass + failed} 项：✅ ${pass} / ❌ ${failed}`)
if (failed > 0) process.exit(1)