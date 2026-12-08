// 交互可视化（R53）测试：纯函数 + 写入路径 + 真实文件 DB 列迁移 + 导出往返。
// 运行：npx tsx scripts/test-visualizations.ts
//
// 这个特性最危险的是**静默丢弃**：可视化必须真正落库、跨重开仍在、导出往返不丢。
// 只测纯函数是不够的——写入路径漏转发、迁移漏加列、导入漏显式兜底，都会让用户
// 以为存进去了、其实没有。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import type { DB } from '../../packages/core/src/db/connection.js'
import {
  KnowledgeService,
  KnowledgeWriteError,
  ExportService,
} from '../../packages/core/src/index.js'
import {
  normalizeVisualizations,
  MAX_VISUALIZATIONS,
  MAX_VISUAL_HTML_BYTES,
} from '../../packages/shared/src/index.js'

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
const j = (v: unknown): string => JSON.stringify(v)
const HTML = '<!DOCTYPE html><html><body><script>1</script></body></html>'

// ───────────────────────────────────────────────────────────────────────────
// [A] normalizeVisualizations：接受的形状与清洗
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] 入参形状（对 LLM 刻意宽容）')
check(
  j(normalizeVisualizations([{ html: HTML, title: '演示' }])) ===
    j([{ id: 'viz-1', title: '演示', html: HTML, description: '' }]),
  '[A1] 标准对象数组：补 id/description 默认值',
  j(normalizeVisualizations([{ html: HTML, title: '演示' }])),
)
check(
  normalizeVisualizations({ html: HTML })[0]?.id === 'viz-1',
  '[A2] 单个对象（忘了包数组）也能用',
)
check(
  normalizeVisualizations(JSON.stringify([{ html: HTML }]))[0]?.html === HTML,
  '[A3] JSON 字符串（列原文 / 桥接层序列化）能解析',
)
check(
  normalizeVisualizations(HTML)[0]?.html === HTML,
  '[A4] 一段裸 HTML 字符串 → 包成单条',
)
check(j(normalizeVisualizations([{ title: '空 html' }])) === j([]), '[A5] 没有 html 的条目被丢弃')
check(j(normalizeVisualizations([HTML, '   '])) === j([{ id: 'viz-1', title: '', html: HTML, description: '' }]), '[A6] 数组里的裸 HTML 字符串也算一条，纯空白丢弃')
check(j(normalizeVisualizations(undefined)) === j([]), '[A7] undefined → 空数组')
check(j(normalizeVisualizations(42)) === j([]), '[A8] 数字 → 空数组')

// ───────────────────────────────────────────────────────────────────────────
// [B] 限条数 / 限字节 / height 归一
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] 限值')
const many = Array.from({ length: MAX_VISUALIZATIONS + 3 }, (_, i) => ({ html: `<p>${i}</p>` }))
check(
  normalizeVisualizations(many).length === MAX_VISUALIZATIONS,
  `[B1] 超过 ${MAX_VISUALIZATIONS} 条的部分被丢弃`,
  String(normalizeVisualizations(many).length),
)
const big = 'x'.repeat(MAX_VISUAL_HTML_BYTES + 1)
check(normalizeVisualizations([{ html: big }]).length === 0, '[B2] 单条超 256KB 整条丢弃（不截断）')
check(
  normalizeVisualizations([{ html: HTML, height: 320 }])[0]?.height === 320,
  '[B3] 合法 height 保留',
)
check(
  normalizeVisualizations([{ html: HTML, height: -5 }])[0]?.height === undefined,
  '[B4] 负数 height 被丢弃（落到默认 16:9）',
)
check(
  normalizeVisualizations([{ html: HTML, height: 12.7 }])[0]?.height === 13,
  '[B5] height 取整',
)

// ───────────────────────────────────────────────────────────────────────────
// [C] 写入路径：create / update
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C] 写入路径')
const db: DB = openDatabase(':memory:')
const ks = new KnowledgeService(db)

const k1 = ks.create({
  title: '页面置换',
  content: '正文',
  visualizations: [{ id: 'v1', title: 'OPT/FIFO/LRU', html: HTML, height: 420 }],
})
check(
  ks.get(k1.knowledge_id)!.visualizations?.length === 1,
  '[C1] create 的可视化落库',
  j(ks.get(k1.knowledge_id)!.visualizations),
)
const k2 = ks.create({ title: '无可视化', content: 'x' })
check(j(ks.get(k2.knowledge_id)!.visualizations) === j([]), '[C2] 不传 → 空数组（不是 undefined）')

const hashBefore = ks.get(k1.knowledge_id)!.content_hash
ks.update(k1.knowledge_id, {
  visualizations: [{ id: 'a', title: 'A', html: HTML }, { id: 'b', title: 'B', html: HTML }],
})
check(
  ks.get(k1.knowledge_id)!.visualizations?.length === 2,
  '[C3] update 整体替换（2 条）',
  String(ks.get(k1.knowledge_id)!.visualizations?.length),
)
check(
  ks.get(k1.knowledge_id)!.content_hash === hashBefore,
  '[C4] 只改可视化：content_hash 纹丝不动（与正文解耦）',
)
ks.update(k1.knowledge_id, { visualizations: [] })
check(j(ks.get(k1.knowledge_id)!.visualizations) === j([]), '[C5] 传 [] = 清空')
ks.update(k1.knowledge_id, { visualizations: [{ id: 'v1', title: '', html: HTML }] })
ks.update(k1.knowledge_id, { title: '改名' })
check(ks.get(k1.knowledge_id)!.visualizations?.length === 1, '[C6] 只改标题：可视化不受影响')
ks.update(k1.knowledge_id, { content: '换了正文' })
check(ks.get(k1.knowledge_id)!.visualizations?.length === 1, '[C7] 只改正文：可视化不被清掉')

// R54：逐条可视化操作（search_replace / upsert / remove）——都不必整组重发。
// 归一后 id 稳定，所以「按 id 定位一条」才成立（这正是「独立 id」的价值）。
const codeOf = (e: unknown): string => (e as { code?: string })?.code ?? `(${(e as Error).name})`
ks.update(k1.knowledge_id, {
  visualizations: [
    { id: 'a', title: 'A', html: '<!DOCTYPE html><html><body><h1>hello</h1><p>x=1</p></body></html>' },
    { id: 'b', title: 'B', html: '<p>B</p>' },
  ],
})
ks.update(k1.knowledge_id, {
  visualization_search_replace: { id: 'a', old: 'x=1', new: 'x=2' },
})
const vlist = ks.get(k1.knowledge_id)!.visualizations ?? []
check(vlist.find((v) => v.id === 'a')?.html.includes('x=2'), '[C8] search_replace 只改目标那一条')
check(vlist.find((v) => v.id === 'b')?.html === '<p>B</p>', '[C9] search_replace 不影响其余可视化')

let conflict = ''
try {
  ks.update(k1.knowledge_id, {
    visualizations: [],
    visualization_search_replace: { id: 'a', old: 'x', new: 'y' },
  })
} catch (e) {
  conflict = codeOf(e)
}
check(conflict === 'VISUALIZATION_OPS_CONFLICT', '[C10] 整体替换与逐条操作互斥', conflict)

let notFound = ''
try {
  ks.update(k1.knowledge_id, {
    visualization_search_replace: { id: 'a', old: '不存在的片段', new: 'y' },
  })
} catch (e) {
  notFound = codeOf(e)
}
check(notFound === 'SEARCH_NOT_FOUND', '[C11] old 找不到报 SEARCH_NOT_FOUND', notFound)

let badId = ''
try {
  ks.update(k1.knowledge_id, { visualization_search_replace: { id: 'nope', old: 'x', new: 'y' } })
} catch (e) {
  badId = codeOf(e)
}
check(badId === 'VISUALIZATION_NOT_FOUND', '[C12] id 不存在报 VISUALIZATION_NOT_FOUND', badId)

ks.update(k1.knowledge_id, { visualization_upsert: { id: 'b', html: '<p>B2</p>', title: 'B改' } })
const bAfter = (ks.get(k1.knowledge_id)!.visualizations ?? []).find((v) => v.id === 'b')
check(bAfter?.html === '<p>B2</p>' && bAfter?.title === 'B改', '[C13] upsert 命中 id：替换那一条')

ks.update(k1.knowledge_id, { visualization_upsert: { html: '<p>new</p>', title: 'C' } })
check(ks.get(k1.knowledge_id)!.visualizations?.length === 3, '[C14] upsert 省略 id：追加一条')

ks.update(k1.knowledge_id, { visualization_remove: { id: 'b' } })
const afterRemove = ks.get(k1.knowledge_id)!.visualizations ?? []
check(afterRemove.length === 2 && !afterRemove.some((v) => v.id === 'b'), '[C15] remove 只删指定的一条')

// ───────────────────────────────────────────────────────────────────────────
// [D] 写后自检：可视化被静默吞掉必须报错
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[D] 写后自检（桩注入）')
type RepoLike = { update: (id: string, patch: unknown) => unknown }
const repoRef = (ks as unknown as { repo: RepoLike }).repo
const origUpdate = repoRef.update.bind(repoRef)
repoRef.update = ((id: string, _p: unknown) => origUpdate(id, {})) as RepoLike['update']
let fired = ''
try {
  ks.update(k1.knowledge_id, {
    visualizations: [{ id: 'v1', title: '', html: '<p>注定写不进去</p>' }],
  })
} catch (e) {
  fired = e instanceof KnowledgeWriteError ? e.code : `(非写入错误: ${(e as Error).name})`
}
repoRef.update = origUpdate
check(
  fired === 'VISUALIZATIONS_WRITE_MISMATCH',
  '[D1] 可视化被吞 → KnowledgeWriteError / VISUALIZATIONS_WRITE_MISMATCH',
  `实际 ${fired}`,
)

// ───────────────────────────────────────────────────────────────────────────
// [E] 真实文件 DB：v22 → v23 的列迁移
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[E] 真实文件 DB 迁移（退到 v22）')
const dir = mkdtempSync(join(tmpdir(), 'akg-viz-'))
const oldPath = join(dir, 'old-v22.db')
{
  const raw = openDatabase(oldPath)
  raw.exec('ALTER TABLE knowledge DROP COLUMN viz')
  raw.prepare("UPDATE meta SET value = '22' WHERE key = 'schema_version'").run()
  raw
    .prepare(
      `INSERT INTO knowledge (knowledge_id, title, content, create_time, update_time)
       VALUES ('kn_legacy', '存量知识点', '正文', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run()
  const cols = (raw.prepare('PRAGMA table_info(knowledge)').all() as Array<{ name: string }>).map((c) => c.name)
  const v = (raw.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value
  check(!cols.includes('viz') && v === '22', `[E1] 前置条件：库确实退回了 v22`, `viz=${cols.includes('viz')} version=${v}`)
  raw.close()
}
const migrated = openDatabase(oldPath)
const migKs = new KnowledgeService(migrated)
check(j(migKs.get('kn_legacy')?.visualizations) === j([]), '[E2] 存量行迁移后默认成空数组')
const newCols = (migrated.prepare('PRAGMA table_info(knowledge)').all() as Array<{ name: string }>).map((c) => c.name)
check(newCols.includes('viz'), '[E3] 迁移补上了 viz 列')
const ver = (migrated.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value
check(Number(ver) === SCHEMA_VERSION, `[E4] schema_version 升到 ${SCHEMA_VERSION}`, ver)
migrated.close()
const reopened = openDatabase(oldPath)
const reKs = new KnowledgeService(reopened)
reKs.update('kn_legacy', { visualizations: [{ id: 'v1', title: '迁移后', html: HTML }] })
reopened.close()
const reopened2 = openDatabase(oldPath)
const reKs2 = new KnowledgeService(reopened2)
check(
  reKs2.get('kn_legacy')!.visualizations?.length === 1,
  '[E5] 重开数据库：迁移幂等，已写入的可视化还在',
  j(reKs2.get('kn_legacy')!.visualizations),
)
reopened2.close()
rmSync(dir, { recursive: true, force: true })

// ───────────────────────────────────────────────────────────────────────────
// [F] JSON bundle 往返：显式列清单最容易漏字段
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[F] JSON bundle 往返')
const src = openDatabase(':memory:')
const srcKs = new KnowledgeService(src)
const srcNode = srcKs.create({
  title: '导出源',
  content: 'C',
  visualizations: [{ id: 'v1', title: '演示', html: HTML, height: 300 }],
})
const bundle = new ExportService(src).exportJson()
check(
  bundle.knowledge.find((k) => k.knowledge_id === srcNode.knowledge_id)?.visualizations?.length === 1,
  '[F1] exportJson 带出可视化',
)
const dst = openDatabase(':memory:')
new ExportService(dst).importJson(bundle)
const dstKs = new KnowledgeService(dst)
check(
  dstKs.get(srcNode.knowledge_id)!.visualizations?.length === 1,
  '[F2] importJson 不丢可视化',
)
// 老 bundle（完全没有 visualizations 键）不能因「缺命名参数」整批失败
const legacyBundle = JSON.parse(JSON.stringify(bundle)) as typeof bundle
for (const k of legacyBundle.knowledge) delete (k as { visualizations?: unknown }).visualizations
const dst2 = openDatabase(':memory:')
const r2 = new ExportService(dst2).importJson(legacyBundle)
const dst2Ks = new KnowledgeService(dst2)
check(
  r2.knowledge === 1 && j(dst2Ks.get(srcNode.knowledge_id)!.visualizations) === j([]),
  '[F3] 老 bundle 缺 visualizations 键时导入仍成功（兜底 []）',
  `导入 ${r2.knowledge} 条`,
)
src.close()
dst.close()
dst2.close()
db.close()

// ───────────────────────────────────────────────────────────────────────────
console.log(`\n总计 ${pass}/${pass + failed} 通过`)
if (failed > 0) {
  console.log(`失败 ${failed} 项`)
  process.exit(1)
}
