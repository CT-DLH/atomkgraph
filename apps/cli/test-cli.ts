// CLI 端到端测试：起真实 HTTP server → spawn akg 子进程 → 校验 stdout
// 运行：cd apps/cli && npx tsx test-cli.ts

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

const tmpDir = mkdtempSync(join(tmpdir(), 'akg-cli-'))
const { createApp } = await import('../server/src/app.js')
const backend = createApp({ dbPath: join(tmpDir, 'test.db') })
const address = await backend.app.listen({ port: 0, host: '127.0.0.1' })
console.log('[0] 后端已启动:', address)

const CLI = join(import.meta.dirname, 'src', 'index.ts')
const env = { ...process.env, AKG_API_BASE: address }

/** 执行 akg 命令（node --import tsx 直跑 TS，避开 Windows 下 npx.cmd 解析问题）。 */
async function akgRaw(args: string[]): Promise<string> {
  const { stdout } = await run(process.execPath, ['--import', 'tsx', CLI, ...args], {
    env,
    maxBuffer: 10 * 1024 * 1024,
  })
  return stdout
}

async function akg(args: string[]): Promise<any> {
  return JSON.parse(await akgRaw(args))
}

// ---- 1) health ----
const h = await akg(['health'])
assert(h.ok === true, 'health.ok 应为 true')
console.log('[1] akg health OK')

// ---- 2) add（自动布局） ----
const root = await akg(['add', '--title', '操作系统', '--type', 'mechanism'])
assert(typeof root.knowledge_id === 'string', '应返回 knowledge_id')
assert(!(root.pos_x === 0 && root.pos_y === 0), '应自动分配位置')
console.log(`[2] akg add OK -> ${root.title} @(${root.pos_x},${root.pos_y})`)

// ---- 3) add 子节点 + tree ----
await akg(['add', '--title', '进程管理', '--parent', root.knowledge_id])
await akg(['add', '--title', '内存管理', '--parent', root.knowledge_id])
const tree = await akg(['tree'])
assert(tree.length === 1 && tree[0].children.length === 2, '树应为 1 根 2 子')
console.log('[3] akg tree OK ->', tree[0].knowledge.title, '→', tree[0].children.map((c: any) => c.knowledge.title).join('/'))

// ---- 4) human 渲染 ----
const humanOut = await akgRaw(['tree', '--human'])
assert(humanOut.includes('操作系统'), 'human 输出应含标题')
assert(humanOut.includes('- '), 'human 输出应为缩进列表')
console.log('[4] akg tree --human OK')

// ---- 5) get / path ----
const detail = await akg(['get', root.knowledge_id])
assert(detail.knowledge.title === '操作系统', 'get 标题应正确')
const childId = tree[0].children[0].knowledge.knowledge_id
const path = await akg(['path', childId])
assert(path.length === 2, 'path 应 2 层')
console.log('[5] akg get / path OK ->', path.map((k: any) => k.title).join(' > '))

// ---- 6) answer ----
const fb = await akg(['answer', childId, '--grade', '5'])
assert(fb.sm2.interval_days === 1, '首次答对间隔应 1 天')
console.log(`[6] akg answer OK -> interval=${fb.sm2.interval_days} mastery=${fb.mastery.score}`)

// ---- 7) progress / weak ----
const prog = await akg(['progress'])
assert(prog[root.knowledge_id] !== undefined, 'progress 应含根节点')
const weak = await akg(['weak'])
assert(Array.isArray(weak), 'weak 应返回数组')
console.log(`[7] akg progress / weak OK -> root=${prog[root.knowledge_id]} weak=${weak.length}`)

// ---- 8) update / rm ----
const upd = await akg(['update', root.knowledge_id, '--content', '操作系统是管理硬件的软件。'])
assert(upd.edit_count === 1, 'update 后 edit_count 应为 1')
await akg(['rm', childId])
let gone = false
try {
  await akg(['get', childId])
} catch (e) {
  gone = (e as Error).message.includes('404')
}
assert(gone, '软删除后 get 应报 404')
console.log('[8] akg update / rm OK')

// ---- 9) 标签 / 题目 / 关系 ----
const tag = await akg(['tag-add', '--name', '计算机科学'])
await akg(['tag-add', '--name', '操作系统', '--parent', tag.tag_id])
const tagTree = await akg(['tag-tree'])
assert(tagTree.length === 1 && tagTree[0].children.length === 1, '标签树应为 1 根 1 子')
const q = await akg(['q-add', '--content', '进程和线程的区别？', '--relate', root.knowledge_id])
assert(typeof q.question_id === 'string', 'q-add 应返回 question_id')
// 关系两端必须都是知识点（relation 表有外键约束指向 knowledge）
const k2 = await akg(['add', '--title', '内存管理A', '--parent', root.knowledge_id])
const rel = await akg(['rel-add', '--from', root.knowledge_id, '--to', k2.knowledge_id, '--type', 'related'])
assert(typeof rel.relation_id === 'string', 'rel-add 应返回 relation_id')
// 幂等：同向同类型重复创建应返回同一条
const rel2 = await akg(['rel-add', '--from', root.knowledge_id, '--to', k2.knowledge_id, '--type', 'related'])
assert(rel.relation_id === rel2.relation_id, 'rel-add 应幂等')
console.log('[9] tag-add / tag-tree / q-add / rel-add OK（含幂等）')

// ---- 10) 错误路径 ----
let errOk = false
try {
  await akg(['add'])
} catch (e) {
  errOk = (e as Error).message.includes('缺少必填参数')
}
assert(errOk, '缺 --title 应报错')
console.log('[10] 参数校验 OK')

// ---- 10.5) import（后端未配 LLM key → 走 mock 拆解模式） ----
const mdPath = join(tmpDir, 'sample.md')
writeFileSync(mdPath, '# 操作系统\n\n操作系统管理硬件与软件资源。\n', 'utf-8')
const imp = await akg(['import', mdPath, '--parent', root.knowledge_id])
assert(typeof imp.created === 'number', 'import 应返回 created 计数')
console.log(`[10.5] akg import OK -> created=${imp.created}`)

// ---- 11) help ----
const helpOut = await akgRaw(['help'])
assert(helpOut.includes('AtomKGraph CLI'), 'help 应输出用法')
assert(helpOut.includes('akg add'), 'help 应含 add 示例')
console.log('[11] akg help OK')

await backend.close()
try {
  rmSync(tmpDir, { recursive: true, force: true })
} catch {
  /* Windows 句柄延迟，忽略 */
}
console.log('\n✅ CLI 端到端测试全部通过（11/11）')
process.exit(0)
