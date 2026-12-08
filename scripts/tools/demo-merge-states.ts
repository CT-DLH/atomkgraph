// 演示「更新补充」的四态（在真实库的**副本**上跑，一个字节都不碰真库）。
//
// 目的：dry-run 全量跑真书时几乎只会出现 create（库里本来就没有那些节点），
// 看不到 update/unchanged/conflict。这里用真实库里的「数据链路层」子树当靶子，
// 人工造出四种情形，再走一遍 plan → apply → 回读，证明：
//   · 新内容包含旧内容 → 覆盖（update）
//   · 旧内容更全       → 不动（unchanged）
//   · 两边各有独有     → 不动、报冲突（conflict）
//   · 库里独有         → 不动、只报告（missing）

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { KnowledgeMerger, type MergeInputNode } from '../../packages/core/src/ingest/knowledge-merge.js'

const REAL = join(process.cwd(), 'apps/server/data/atomkgraph.db')
const PARENT = 'kn_342c7beab45a4c39'

function main(): void {
  const dir = mkdtempSync(join(tmpdir(), 'akg-demo-'))
  const dbPath = join(dir, 'demo.db')
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${REAL}${suffix}`
    if (existsSync(src)) copyFileSync(src, `${dbPath}${suffix}`)
  }
  mkdirSync(dir, { recursive: true })

  const db = openDatabase(dbPath)
  try {
    const repo = new KnowledgeRepository(db)
    const svc = new KnowledgeService(db)
    const root = repo.findById(PARENT)
    const link = repo.findChildren(PARENT).find((c) => c.title === '数据链路层')
    if (!root || !link) {
      console.error('副本里没找到 计算机网络 / 数据链路层')
      process.exit(2)
    }
    const parentId = link.knowledge_id
    console.log(`副本：${dbPath}`)
    console.log(`挂载点：${root.title} / ${link.title}（现有 ${repo.findChildren(parentId).length} 个子节点）\n`)

    // ---- 造四个手写节点（模拟用户已有的笔记）----
    const OLD_A = '链路管理负责建立、维持和释放数据链路层连接。'
    const OLD_B = '封装成帧就是在网络层数据报前后加首部和尾部，形成帧。'
    const OLD_C = '流量控制防止发送方把接收方淹没，典型实现是滑动窗口。'
    svc.create({ title: '演示·链路管理', content: OLD_A, parent_id: parentId, knowledge_type: 'fact' })
    svc.create({ title: '演示·流量控制', content: OLD_C, parent_id: parentId, knowledge_type: 'mechanism' })
    svc.create({
      title: '演示·封装成帧',
      content: `${OLD_B}\n帧长受 MTU 约束；透明传输用字节填充或比特填充避免误判帧边界。`,
      parent_id: parentId,
      knowledge_type: 'fact',
    })
    svc.create({ title: '演示·我自己的笔记', content: '这条库里独有，本次没有抽到。', parent_id: parentId, knowledge_type: 'fact' })
    console.log(`已造 4 个手写节点，父节点现有 ${repo.findChildren(parentId).length} 个子节点\n`)

    // ---- 本次「抽到」的内容：A 更全 / B 更窄 / C 换了说法 ----
    const NEW_A = `${OLD_A}\n面向连接的服务需要显式建链，无连接服务没有这一阶段。`
    const NEW_B = '封装成帧就是把数据加上首尾，形成帧。'
    const NEW_C = '流量控制通过接收窗口通告让发送方调整速率。'
    const nodes: MergeInputNode[] = [
      { title: '演示·链路管理', content: NEW_A, knowledge_type: 'fact' },
      { title: '演示·封装成帧', content: NEW_B, knowledge_type: 'fact' },
      { title: '演示·流量控制', content: NEW_C, knowledge_type: 'mechanism' },
      { title: '演示·透明传输', content: '字节填充把数据里的 ESC 变成 ESC ESC。', knowledge_type: 'fact' },
    ]

    const merger = new KnowledgeMerger(db)
    const plan = merger.plan(parentId, nodes, { reportMissing: true })
    console.log(`比对计划：create=${plan.counts.create} update=${plan.counts.update} unchanged=${plan.counts.unchanged} conflict=${plan.counts.conflict} missing=${plan.counts.missing}`)
    for (const it of plan.items) {
      console.log(`  [${it.action.padEnd(9)}] ${it.title}  新 ${it.new_chars} / 旧 ${it.old_chars}  ${it.reason}`)
    }

    // ---- 执行并逐条回读，证明「说的」和「做的」一致 ----
    const r = merger.apply(plan, { dryRun: false })
    console.log(`\n落库：created=${r.created} updated=${r.updated} mismatch=${r.mismatch.length}${r.mismatch.length ? ' ' + r.mismatch.join('; ') : ''}`)

    const after = (title: string): string => repo.findChildren(parentId).find((c) => c.title === title)?.content ?? '（不存在）'
    console.log('\n回读：')
    console.log(`  演示·链路管理   → ${after('演示·链路管理') === NEW_A ? '已被更全的内容覆盖 ✓' : '未变 ✗'}`)
    console.log(`  演示·封装成帧   → ${after('演示·封装成帧').includes('MTU') ? '旧内容保留（没被更窄的新稿冲掉）✓' : '被覆盖 ✗'}`)
    console.log(`  演示·流量控制   → ${after('演示·流量控制') === OLD_C ? '冲突未覆盖 ✓' : '被覆盖 ✗'}`)
    console.log(`  演示·我自己的笔记 → ${after('演示·我自己的笔记').includes('库里独有') ? '仍在（missing 不删）✓' : '被删 ✗'}`)
    console.log(`  演示·透明传输   → ${after('演示·透明传输').length > 10 ? '已新建 ✓' : '未建 ✗'}`)

    // 幂等：同一份输入再跑一次，应该一个 create 都没有
    const plan2 = merger.plan(parentId, nodes, { reportMissing: true })
    console.log(`\n再跑一次（幂等）：create=${plan2.counts.create} update=${plan2.counts.update} unchanged=${plan2.counts.unchanged}`)
  } finally {
    try {
      db.close()
    } catch {
      /* 已关 */
    }
    closeDatabase()
    // Windows 上 sqlite 句柄释放有延迟，删不掉就留着并打印路径（不能因为清理失败把结论吞掉）
    let removed = false
    for (let i = 0; i < 3 && !removed; i++) {
      try {
        rmSync(dir, { recursive: true, force: true })
        removed = true
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
      }
    }
    console.log(removed ? `\n副本已删除（真库未被改动）` : `\n副本留在 ${dir}（真库未被改动）`)
  }
}

main()
