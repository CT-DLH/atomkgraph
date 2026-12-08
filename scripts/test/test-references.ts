// 参考文献（R24）测试：纯函数 + 写入路径 + **真实文件 DB 的列迁移**。
// 运行：npx tsx scripts/test-references.ts
//
// 这个特性横跨 5 个入口（HTTP / MCP / CLI / akg_batch / 导入）与 3 个出口
// （网页 / Markdown 导出 / JSON bundle），任何一处「静默丢弃」都会让用户
// 以为文献存进去了、其实没有。所以除了纯函数，重点覆盖：
//   · 写入路径（create / update）真的落库，且脏清单被归一；
//   · 写后自检能抓住「被吞掉」的文献（桩注入，不等它自然发生）；
//   · v14 → v15 的真实文件迁移（新列 + 存量默认空）；
//   · JSON bundle 与 Markdown 两个出口不丢文献。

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
  normalizeReferences,
  composeReferencesMarkdown,
  withReferences,
  REFERENCES_HEADING,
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

// ───────────────────────────────────────────────────────────────────────────
// [A] normalizeReferences：接受的形状
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] 入参形状（对 LLM 刻意宽容）')
check(j(normalizeReferences(['《高等数学》同济七版'])) === j(['《高等数学》同济七版']), '[A1] 标准数组原样通过')
check(j(normalizeReferences('甲\n乙')) === j(['甲', '乙']), '[A2] 一段多行文本也被接受', j(normalizeReferences('甲\n乙')))
check(j(normalizeReferences(['甲\n乙'])) === j(['甲', '乙']), '[A3] 数组元素里塞了多行（AI 常这么干）→ 拆开')
check(j(normalizeReferences(['甲\r\n乙'])) === j(['甲', '乙']), '[A4] CRLF 也拆得对')
check(j(normalizeReferences([42, null, '甲', {}])) === j(['甲']), '[A5] 非字符串元素静默忽略，不抛错')
check(j(normalizeReferences(undefined)) === j([]), '[A6] undefined → 空数组')
check(j(normalizeReferences(null)) === j([]), '[A7] null → 空数组')
check(j(normalizeReferences(123)) === j([]), '[A8] 数字 → 空数组')
check(j(normalizeReferences(['  甲  '])) === j(['甲']), '[A9] 首尾空白被去掉')

// ───────────────────────────────────────────────────────────────────────────
// [B] 列表标记剥离：该剥的剥、不该剥的一个字都不能动
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] 行首列表标记')
const markCases: Array<[string, string]> = [
  ['1. 张三. 高等数学', '张三. 高等数学'],
  ['1.张三. 高等数学', '张三. 高等数学'],
  ['1、李四. 线性代数', '李四. 线性代数'],
  ['2) 王五. 概率论', '王五. 概率论'],
  ['（3）赵六. 数理统计', '赵六. 数理统计'],
  ['(4) 钱七. 复变函数', '钱七. 复变函数'],
  ['[5] 孙八. 实变函数', '孙八. 实变函数'],
  ['① 周九. 拓扑学', '周九. 拓扑学'],
  ['- 吴十. 抽象代数', '吴十. 抽象代数'],
  ['* 郑一. 微分几何', '郑一. 微分几何'],
  ['• 王二. 泛函分析', '王二. 泛函分析'],
]
for (const [input, want] of markCases) {
  check(normalizeReferences([input])[0] === want, `[B] 剥标记 ${j(input)}`, j(normalizeReferences([input])[0]))
}
// 不该误伤的：小数点在文献里太常见（第 3.2 节、V1.5、3.14）
check(
  normalizeReferences(['3.14 是圆周率的近似值'])[0] === '3.14 是圆周率的近似值',
  '[B12] 「3.14 是…」不被当成第 3 条剥掉（前瞻要求后接空白或汉字）',
  j(normalizeReferences(['3.14 是圆周率的近似值'])[0]),
)
check(
  normalizeReferences(['1.5 倍标准差'])[0] === '1.5 倍标准差',
  '[B13] 「1.5 倍」不剥',
  j(normalizeReferences(['1.5 倍标准差'])[0]),
)
check(
  normalizeReferences(['第 3.2 节 极限的定义'])[0] === '第 3.2 节 极限的定义',
  '[B14] 「第 3.2 节」不剥（标记必须在行首）',
)
check(
  normalizeReferences(['《线性代数》同济版 P32'])[0] === '《线性代数》同济版 P32',
  '[B15] 没有标记时原样保留',
)

// ───────────────────────────────────────────────────────────────────────────
// [C] 剔标题行 / 去重 / 去空行
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C] 剔标题行、去重、去空行')
const wholeBlock = '## 参考文献\n\n1. 张三. 高等数学\n2. 李四. 线性代数\n'
check(
  j(normalizeReferences(wholeBlock)) === j(['张三. 高等数学', '李四. 线性代数']),
  '[C1] 整块清单（含 `## 参考文献` 标题）→ 只留条目，不会渲染出两个标题',
  j(normalizeReferences(wholeBlock)),
)
check(j(normalizeReferences(['参考文献：', '甲'])) === j(['甲']), '[C2] 「参考文献：」也被当标题剔掉')
check(j(normalizeReferences(['References', '甲'])) === j(['甲']), '[C3] 英文 References 同样剔掉')
check(
  j(normalizeReferences(['甲', '  ', '甲', '\t', '乙'])) === j(['甲', '乙']),
  '[C4] 去重（保留首次出现顺序）+ 去纯空白行',
  j(normalizeReferences(['甲', '  ', '甲', '\t', '乙'])),
)
check(
  j(normalizeReferences(['1. 甲', '2. 甲'])) === j(['甲']),
  '[C5] 剥完标记后才去重：`1. 甲` 与 `2. 甲` 是重复的',
  j(normalizeReferences(['1. 甲', '2. 甲'])),
)
check(
  j(normalizeReferences(['书名](https://a.b) 是链接'])) === j(['书名](https://a.b) 是链接']),
  '[C6] Markdown 链接原样保留（渲染时才变链接）',
)

// ───────────────────────────────────────────────────────────────────────────
// [D] 合成：附在内容最后的那一节
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[D] 合成')
check(
  composeReferencesMarkdown(['甲', '乙']) === `### ${REFERENCES_HEADING}\n\n1. 甲\n2. 乙`,
  '[D1] 标题 + 显式编号（MCP 文本输出 / 导出件不做自动编号，源码里就得带上）',
  j(composeReferencesMarkdown(['甲', '乙'])),
)
check(composeReferencesMarkdown([]) === '', '[D2] 空清单 → 空串（不留孤零零的标题）')
check(composeReferencesMarkdown(['  ', '1.']) === '', '[D3] 全脏值 → 空串')
check(composeReferencesMarkdown(undefined) === '', '[D4] undefined → 空串')
check(
  withReferences('正文', ['甲']) === `正文\n\n### ${REFERENCES_HEADING}\n\n1. 甲`,
  '[D5] withReferences：正文与文献之间恰好一个空行',
)
check(
  withReferences('正文\n\n\n', ['甲']).startsWith('正文\n\n###'),
  '[D6] withReferences 先把正文尾部换行抹平，不留三连空行',
)
check(withReferences('', ['甲']).startsWith('### '), '[D7] 正文为空时只出文献一节')
check(withReferences('正文', []) === '正文', '[D8] 无文献时正文原样')

// ───────────────────────────────────────────────────────────────────────────
// [E] 写入路径：create
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[E] 写入路径 create')
const db: DB = openDatabase(':memory:')
const ks = new KnowledgeService(db)

const k1 = ks.create({
  title: '中值定理',
  content: '若 f 在 [a,b] 连续…',
  references: ['1. 《高等数学》同济七版 §3.2', '《数学分析》华东师大 P112', '《高等数学》同济七版 §3.2'],
})
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['《高等数学》同济七版 §3.2', '《数学分析》华东师大 P112']),
  '[E1] create 的脏清单被归一后落库（剥标记 + 去重）',
  j(ks.get(k1.knowledge_id)!.references),
)
const k2 = ks.create({ title: '无文献节点', content: 'x' })
check(j(ks.get(k2.knowledge_id)!.references) === j([]), '[E2] 不传 references → 落库为空数组（不是 undefined）')
const k3 = ks.create({ title: '整块文本', references: ['## 参考文献\n1. 甲\n2. 乙'] as never })
check(
  j(ks.get(k3.knowledge_id)!.references) === j(['甲', '乙']),
  '[E3] 直接塞一整段多行文本也能用',
  j(ks.get(k3.knowledge_id)!.references),
)

// ───────────────────────────────────────────────────────────────────────────
// [F] 写入路径：update
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[F] 写入路径 update')
/**
 * 吞掉异常的 update。
 *
 * 变异测试里 `update` 可能直接抛错（例：把 `references` 从 PLAIN_KEYS 摘掉后，
 * 本组每次 update 都退化成空 patch → `EMPTY_UPDATE`）。若让异常冒出去，
 * 脚本会**崩在一个 update 上**，后面几十条断言一起被带走，于是「到底哪几条
 * 没被覆盖」就看不出来了——这正是 R22-4 记下的「崩溃式变红」。
 * 所以这里把错误记成一条红断言，保证脚本跑完全程。
 * 返回 `null` 表示没抛错（不代表写进去了，落库与否仍由各断言回读判定）。
 */
function safe(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (e) {
    const code = (e as { code?: string }).code
    return `(抛错 ${(e as Error).name}${code ? '/' + code : ''})`
  }
}
const tryUpdate = (id: string, patch: Record<string, unknown>): string | null =>
  safe(() => ks.update(id, patch as never))
check(tryUpdate(k1.knowledge_id, { references: ['3. 新文献 A', '新文献 B'] }) === null, '[F0] update 不抛错（不是「没报错就当成功」，下面逐条回读）')
const hashBefore = ks.get(k1.knowledge_id)!.content_hash
const contentBefore = ks.get(k1.knowledge_id)!.content
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['新文献 A', '新文献 B']),
  '[F1] update 整体替换（旧的两条被换掉，不是追加）',
  j(ks.get(k1.knowledge_id)!.references),
)
check(
  ks.get(k1.knowledge_id)!.content_hash === hashBefore && ks.get(k1.knowledge_id)!.content === contentBefore,
  '[F2] 只改参考文献：正文与 content_hash 纹丝不动（hash 只代表正文）',
)
tryUpdate(k1.knowledge_id, { references: [] })
check(j(ks.get(k1.knowledge_id)!.references) === j([]), '[F3] 传 [] = 清空（与「省略」不同）')
tryUpdate(k1.knowledge_id, { references: ['留下来的'] })
tryUpdate(k1.knowledge_id, { title: '中值定理（改名）' })
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['留下来的']),
  '[F4] 只改标题：参考文献不受影响（PATCH 语义 / 没传就不动）',
)
tryUpdate(k1.knowledge_id, { content: '换了正文' })
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['留下来的']),
  '[F5] 只改正文：参考文献不被清掉（正文与文献是两回事）',
)
tryUpdate(k1.knowledge_id, { content_search_replace: { old: '换了正文', new: '再换一次正文' } })
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['留下来的']),
  '[F6] 走 content_search_replace 改正文，文献同样不受影响',
)
check(
  ks.get(k1.knowledge_id)!.content === '再换一次正文',
  '[F7] 局部替换真的生效（不是「没报错就当成功」）',
)

// ───────────────────────────────────────────────────────────────────────────
// [G] 写后自检：文献被静默吞掉必须报错
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[G] 写后自检（桩注入）')
// 桩：让 repo.update 忽略本次 patch（模拟「返回成功但没写进去」）
type RepoLike = { update: (id: string, patch: unknown) => unknown }
const repoRef = (ks as unknown as { repo: RepoLike }).repo
const origUpdate = repoRef.update.bind(repoRef)
repoRef.update = ((id: string, _p: unknown) => origUpdate(id, {})) as RepoLike['update']
let fired = ''
try {
  ks.update(k1.knowledge_id, { references: ['这段文献注定写不进去'] })
} catch (e) {
  fired = e instanceof KnowledgeWriteError ? e.code : `(非写入错误: ${(e as Error).name})`
}
repoRef.update = origUpdate
check(fired === 'REFERENCES_WRITE_MISMATCH', '[G1] 文献被吞 → KnowledgeWriteError / REFERENCES_WRITE_MISMATCH（不假装成功）', `实际 ${fired}`)
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['留下来的']),
  '[G2] 报错后库里的文献保持原样（没有半截写入）',
)
// 桩撤掉后能正常写（证明上一条不是「永远失败」的假象）
tryUpdate(k1.knowledge_id, { references: ['写入恢复正常'] })
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['写入恢复正常']),
  '[G3] 桩撤掉后写入恢复正常（G1 的红不是环境问题）',
)

// ───────────────────────────────────────────────────────────────────────────
// [H] 版本历史与回滚：文献必须跟着走
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[H] 版本历史')
tryUpdate(k1.knowledge_id, { references: ['第一版文献'] })
tryUpdate(k1.knowledge_id, { references: ['第二版文献'] })
const revs = ks.listRevisions(k1.knowledge_id)
check(revs.length >= 2, '[H1] 改文献同样留下历史版本（回滚才有的可回）', `${revs.length} 版`)
// 快照存的是**改前**状态：最新一版的文献应当是「第一版」
const newestRev = revs[0]
const newestSnap = JSON.parse(newestRev?.snapshot ?? '{}') as { references?: string[] }
check(
  j(newestSnap.references) === j(['第一版文献']),
  '[H2] 版本快照里带着当时的文献（快照 = 改前状态，所以最新一版存的是第一版）',
  j(newestSnap.references),
)
safe(() => ks.rollback(k1.knowledge_id, newestRev?.revision_id ?? ''))
check(
  j(ks.get(k1.knowledge_id)!.references) === j(['第一版文献']),
  '[H3] 回滚把参考文献一起还原（曾经漏掉 → 正文回来了、出处还是新的半截状态）',
  j(ks.get(k1.knowledge_id)!.references),
)
// 老版本快照（R24 之前的）里没有 references 键：回滚它**不能**把现有文献清空
{
  const cur = ks.get(k1.knowledge_id)!
  const legacySnap = { ...cur, title: '老标题（R23 时代）', content: '老正文' } as Record<string, unknown>
  delete legacySnap.references
  const legacyRevId = 'rev_legacy_no_refs'
  db.prepare(
    `INSERT INTO knowledge_revision (revision_id, knowledge_id, snapshot, change_note, create_time)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(legacyRevId, k1.knowledge_id, JSON.stringify(legacySnap), 'legacy', new Date().toISOString())
  ks.rollback(k1.knowledge_id, legacyRevId)
  const after = ks.get(k1.knowledge_id)!
  check(
    after.title === '老标题（R23 时代）' && j(after.references) === j(['第一版文献']),
    '[H4] 回滚到「R24 之前的旧快照」：正文按快照还原，但**不拿 `?? []` 清空**现有文献',
    `title=${after.title} refs=${j(after.references)}`,
  )
}

// ───────────────────────────────────────────────────────────────────────────
// [I] 真实文件 DB：v14 → v15 的列迁移
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[I] 真实文件 DB 迁移（v14 → v15）')
const dir = mkdtempSync(join(tmpdir(), 'akg-refs-'))
const oldPath = join(dir, 'old-v14.db')
{
  // 造一个**真的 v14 库**：先用当前代码建库（真实全量 schema），再把它退回 v14——
  // DROP 掉 refs 列 + 把 schema_version 改回 14。比手搓一张精简表更接近线上；
  // 也比「只 import 一个 raw Database」少一个跨包依赖（scripts 取不到 better-sqlite3）。
  const raw = openDatabase(oldPath)
  raw.exec('ALTER TABLE knowledge DROP COLUMN refs')
  raw.prepare("UPDATE meta SET value = '14' WHERE key = 'schema_version'").run()
  raw
    .prepare(
      `INSERT INTO knowledge (knowledge_id, title, content, create_time, update_time)
       VALUES ('kn_legacy', '存量知识点', '正文', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run()
  const cols = (raw.prepare('PRAGMA table_info(knowledge)').all() as Array<{ name: string }>).map((c) => c.name)
  const v = (raw.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value
  check(
    !cols.includes('refs') && v === '14',
    '[I1] 前置条件：库确实退回了 v14（无 refs 列、schema_version=14）',
    `refs 列：${cols.includes('refs') ? '仍在' : '已移除'}；version=${v}`,
  )
  raw.close()
}
const migrated = openDatabase(oldPath)
const migKs = new KnowledgeService(migrated)
const legacy = migKs.get('kn_legacy')
check(legacy !== null, '[I2] 存量行迁移后仍读得到（没被建表/迁移搞坏）')
check(j(legacy?.references) === j([]), '[I3] 存量行的参考文献默认成空数组', j(legacy?.references))
const newCols = (migrated.prepare('PRAGMA table_info(knowledge)').all() as Array<{ name: string }>).map((c) => c.name)
check(newCols.includes('refs'), '[I4] 迁移补上了 refs 列')
const ver = (migrated.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value
check(Number(ver) === SCHEMA_VERSION, `[I5] schema_version 从 14 升到 ${SCHEMA_VERSION}`, ver)
// 迁移后写入正常 + 重新打开幂等
safe(() => migKs.update('kn_legacy', { references: ['迁移后加的文献'] }))
migrated.close()
const reopened = openDatabase(oldPath)
const reKs = new KnowledgeService(reopened)
check(
  j(reKs.get('kn_legacy')!.references) === j(['迁移后加的文献']),
  '[I6] 重开数据库：列迁移幂等，且已写入的文献还在',
  j(reKs.get('kn_legacy')!.references),
)
reopened.close()
rmSync(dir, { recursive: true, force: true })

// ───────────────────────────────────────────────────────────────────────────
// [J] JSON bundle 往返：导入导出的显式列清单最容易漏字段
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[J] JSON bundle 往返')
const src = openDatabase(':memory:')
const srcKs = new KnowledgeService(src)
const srcNode = srcKs.create({ title: '导出源', content: 'C', references: ['1. 甲. 书一', '乙. 书二'] })
const bundle = new ExportService(src).exportJson()
check(
  j(bundle.knowledge.find((k) => k.knowledge_id === srcNode.knowledge_id)?.references) === j(['甲. 书一', '乙. 书二']),
  '[J1] exportJson 带出参考文献',
  j(bundle.knowledge.find((k) => k.knowledge_id === srcNode.knowledge_id)?.references),
)
const dst = openDatabase(':memory:')
new ExportService(dst).importJson(bundle)
const dstKs = new KnowledgeService(dst)
check(
  j(dstKs.get(srcNode.knowledge_id)!.references) === j(['甲. 书一', '乙. 书二']),
  '[J2] importJson 不丢参考文献（导入语句是显式列清单，漏一列就静默丢数据）',
  j(dstKs.get(srcNode.knowledge_id)!.references),
)
// 老 bundle（完全没有 references 键）不能因「缺命名参数」整批失败
const legacyBundle = JSON.parse(JSON.stringify(bundle)) as typeof bundle
for (const k of legacyBundle.knowledge) delete (k as { references?: string[] }).references
const dst2 = openDatabase(':memory:')
const r2 = new ExportService(dst2).importJson(legacyBundle)
const dst2Ks = new KnowledgeService(dst2)
check(
  r2.knowledge === 1 && j(dst2Ks.get(srcNode.knowledge_id)!.references) === j([]),
  '[J3] 老 bundle 缺 references 键时导入仍成功（兜底为 []），不会整批失败',
  `导入 ${r2.knowledge} 条`,
)
src.close()
dst.close()
dst2.close()
db.close()

// ───────────────────────────────────────────────────────────────────────────
// [K] Markdown 导出：页面所见 = 导出所得
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[K] Markdown 导出')
const expDb = openDatabase(':memory:')
const expKs = new KnowledgeService(expDb)
const expNode = expKs.create({
  title: '导出一节',
  content: '这里是正文。',
  references: ['1. 《高等数学》同济七版', '[维基百科·中值定理](https://zh.wikipedia.org/wiki/中值定理)'],
})
const md = new ExportService(expDb).exportTreeMarkdown(expNode.knowledge_id)
check(md.includes(`### ${REFERENCES_HEADING}`), '[K1] 导出件里有「参考文献」一节')
check(md.includes('1. 《高等数学》同济七版'), '[K2] 条目带编号且剥掉了输入里的 `1. ` 前缀', )
check(md.includes('2. [维基百科·中值定理](https://'), '[K3] 链接型条目原样导出（渲染时才是链接）')
const iBody = md.indexOf('这里是正文。')
const iRefs = md.indexOf(`### ${REFERENCES_HEADING}`)
check(iBody >= 0 && iRefs > iBody, '[K4] 参考文献排在正文**之后**（「附在内容最后」）')
const noRefs = expKs.create({ title: '无文献', content: '正文二' })
const md2 = new ExportService(expDb).exportTreeMarkdown(noRefs.knowledge_id)
check(!md2.includes(REFERENCES_HEADING), '[K5] 没有参考文献的节点不出现空标题')
expDb.close()

// ───────────────────────────────────────────────────────────────────────────
console.log(`\n总计 ${pass}/${pass + failed} 通过`)
if (failed > 0) {
  console.log(`失败 ${failed} 项`)
  process.exit(1)
}
