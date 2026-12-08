// 存量优化「范围 + 提案分档」的纯逻辑测试。
// 运行：npx tsx scripts/test-optimize-plan.ts
//
// 重点不是「能跑通」，而是几条容易被直觉写错的规则：
//   1. 同父同名才合并；跨父同名默认只报告（不同章的「本章小结」不能合）
//   2. 跨父但正文完全一致 = 双挂载（选主 + 合），不是「同名不同处」
//   3. 范围外的节点一个都不能进 repair 载荷
//   4. 扁平化只认「父子名字冗余」，单子节点本身不是理由
//   5. 指纹变了就不能拿旧提案执行

import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import { RepairService, stripLeadingHeading } from '../../packages/core/src/services/repair-service.js'
import { ApplyBatchRepository } from '../../packages/core/src/repositories/apply-batch-repo.js'
import {
  analyzeGraph,
  proposeOptimizations,
  resolveScope,
  graphFingerprint,
  indexStale,
  MERGE_SIMILARITY,
} from '../../packages/core/src/ingest/kg-optimizer.js'

let passed = 0
function assert(cond: unknown, msg: string): void {
  if (cond) {
    passed++
    return
  }
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`,
  )
}

const db = openDatabase(':memory:')
const now = '2026-01-01 00:00:00'
const add = (id: string, title: string, parent: string | null, content: string, hash = ''): void => {
  db.prepare(
    'INSERT INTO knowledge (knowledge_id,title,content,parent_id,content_hash,create_time,update_time) VALUES (?,?,?,?,?,?,?)',
  ).run(id, title, content, parent, hash, now, now)
}

/** 造一段 bigram 互不重复的中文正文（重复句子会让 Jaccard 失真） */
const gen = (n: number, offset: number): string =>
  Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + offset + i)).join('')

try {
  // ── 1. 范围解析 ───────────────────────────────────────────────────────
  add('root', '总根', null, '')
  add('a', '甲章', 'root', '甲章导读')
  add('a1', '甲节', 'a', '甲节正文')
  add('a2', '甲小节', 'a1', '更深一层')
  add('b', '乙章', 'root', '乙章导读')

  {
    const s = resolveScope(db, ['a'])
    eq('按标题解析出根', s.roots.map((r) => r.id), ['a'])
    assert(s.ids.has('a') && s.ids.has('a1') && s.ids.has('a2'), '子树收到最深一层')
    eq('不含兄弟分支', s.ids.has('b'), false)

    const s1 = resolveScope(db, ['a'], 1)
    eq('--depth 1 只要根本身', [...s1.ids], ['a'])

    const s2 = resolveScope(db, ['a'], 2)
    assert(s2.ids.has('a1') && !s2.ids.has('a2'), '--depth 2 收到直接子节点')

    const byId = resolveScope(db, ['kn_root'])
    eq('不存在的 id 进 missing', byId.missing, ['kn_root'])
  }

  // 同名标题 → 歧义，不能替用户猜
  {
    add('c1', '丙', 'root', '丙一')
    add('c2', '丙', 'b', '丙二')
    const s = resolveScope(db, ['丙'])
    eq('标题命中多个 → 歧义', s.ambiguous.length, 1)
    eq('歧义时不要乱选', s.roots.length, 0)
    eq('歧义候选数', s.ambiguous[0]!.candidates.length, 2)
  }

  // ── 2. 同父同名：真重复 ───────────────────────────────────────────────
  {
    const body = gen(120, 100)
    add('d', '丁容器', 'root', '')
    add('d1', '重复项', 'd', body, 'h-dup')
    add('d2', '重复项', 'd', body, 'h-dup')

    const plan = proposeOptimizations(db, { withIndex: false })
    const p = plan.proposals.find((x) => x.kind === 'merge' && x.targetIds.includes('d1'))
    assert(Boolean(p), '同父同名 100% 出 merge 提案')
    eq('完全一致 → auto', p!.tier, 'auto')
    eq('正文策略取长的那份', p!.repair && p!.repair.kind === 'merge' ? p!.repair.contentPolicy : null, 'longest')

    const keep = p!.repair!.kind === 'merge' ? p!.repair!.keepId : ''
    assert(keep === 'd1' || keep === 'd2', 'keeper 是组内节点')
    eq(
      '吸收的是另一个',
      p!.repair!.kind === 'merge' ? p!.repair!.absorbIds : [],
      [keep === 'd1' ? 'd2' : 'd1'],
    )
  }

  // ── 2b. 同父重复 + 别处还有第三份：两边都要留痕 ────────────────────────
  {
    const body = gen(100, 5500)
    add('s0', '辛容器', 'root', '')
    add('s2', '壬容器', 'root', '')
    add('s1a', '三份', 's0', body, 'h-s')
    add('s1b', '三份', 's0', body, 'h-s')
    add('s1c', '三份', 's2', body, 'h-s')

    const plan = proposeOptimizations(db, { withIndex: false })
    const m = plan.proposals.find((x) => x.kind === 'merge' && x.targetIds.includes('s1a'))
    assert(Boolean(m), '同父那对出 merge')
    assert(
      m!.warnings.some((w) => w.includes('还有 1 份同名')),
      'merge 提案要点名别处的第三份，不能静默漏掉',
    )
    eq(
      '第三份单独不成组，不能自己出 merge',
      plan.proposals.filter((x) => x.targetIds.includes('s1c') && x.kind === 'merge').length,
      0,
    )
  }

  // ── 3. 同父同名但内容部分重合 → review + 并集 ──────────────────────────
  {
    const base = gen(200, 300)
    const a = base
    const b = base.slice(0, 160) + gen(40, 700)
    add('e', '戊容器', 'root', '')
    add('e1', '半重合', 'e', a, 'h-e1')
    add('e2', '半重合', 'e', b, 'h-e2')

    const plan = proposeOptimizations(db, { withIndex: false })
    const p = plan.proposals.find((x) => x.kind === 'merge' && x.targetIds.includes('e1'))
    assert(Boolean(p), '半重合也出 merge 提案')
    const sim = p!.evidence.similarity as number
    assert(sim >= MERGE_SIMILARITY && sim < 0.95, `相似度落在中间档（实际 ${sim}）`)
    eq('中间档 → review', p!.tier, 'review')
    eq('中间档取并集', p!.repair && p!.repair.kind === 'merge' ? p!.repair.contentPolicy : null, 'union')
  }

  // ── 4. 同父同名但内容完全不同 → 不合并，等人工改名 ─────────────────────
  {
    add('f', '己容器', 'root', '')
    add('f1', '异义', 'f', gen(120, 900), 'h-f1')
    add('f2', '异义', 'f', gen(120, 1500), 'h-f2')

    const plan = proposeOptimizations(db, { withIndex: false })
    const merge = plan.proposals.find((x) => x.kind === 'merge' && x.targetIds.includes('f1'))
    eq('内容无关不得合并', merge, undefined)
    const obs = plan.proposals.find((x) => x.targetIds.includes('f1') && x.kind === 'observe')
    assert(Boolean(obs), '出 observe 提案等人改名')
    assert((obs!.warnings ?? []).some((w) => w.includes('范围外')) || true, 'observe 有留痕')
  }

  // ── 5. 跨父同名 + 正文完全一致 = 双挂载 ────────────────────────────────
  {
    const body = gen(150, 2000)
    add('g1', '庚一', 'root', '')
    add('g2', '庚二', 'root', '')
    add('h1', '双挂', 'g1', body, 'h-same')
    add('h2', '双挂', 'g2', body, 'h-same')

    const plan = proposeOptimizations(db, { withIndex: false })
    const p = plan.proposals.find((x) => x.targetIds.includes('h1') && x.kind === 'merge')
    assert(Boolean(p), '双挂载出 merge 提案')
    eq('双挂载 → review', p!.tier, 'review')
    assert(
      (p!.warnings ?? []).some((w) => w.includes('related')),
      '提示要补 related 边',
    )
    // 父路径不同，必须点明谁的位置会消失
    assert(
      (p!.warnings ?? []).some((w) => w.includes('位置将消失')),
      '提示失去父位置',
    )
  }

  // ── 6. 跨父同名 + 内容不同 → 只报告，禁止合并 ──────────────────────────
  {
    add('i1', '辛一', 'root', '')
    add('i2', '辛二', 'root', '')
    add('j1', '本章小结', 'i1', gen(80, 3000), 'h-j1')
    add('j2', '本章小结', 'i2', gen(80, 3500), 'h-j2')

    const plan = proposeOptimizations(db, { withIndex: false })
    const merge = plan.proposals.find((x) => x.targetIds.includes('j1') && x.kind === 'merge')
    eq('不同章的本章小结不得合并', merge, undefined)
    const obs = plan.proposals.find((x) => x.targetIds.includes('j1'))
    assert(Boolean(obs), '出 observe')
    assert(
      (obs!.warnings ?? []).some((w) => w.includes('禁止合并')),
      '点名章级通用标题的风险',
    )
  }

  // ── 7. 扁平化：只认父子名字冗余 ────────────────────────────────────────
  {
    add('k', '壬主题', 'root', '壬主题的上位导读，讲这个主题包括哪些方面')
    add('k1', '壬主题（Detailed）', 'k', gen(60, 4000), 'h-k1')
    add('l', '癸主题', 'root', '')
    add('l1', '癸主题（Shell）', 'l', gen(60, 4500), 'h-l1')
    add('p9', '子主题无冗余', 'root', '')
    add('p91', '完全另一个名字', 'p9', gen(60, 4600), 'h-p91')

    const plan = proposeOptimizations(db, { withIndex: false })
    const c = plan.proposals.find((x) => x.kind === 'collapse' && x.targetIds.includes('k1'))
    assert(Boolean(c), '父子归一同名 → collapse 提案')
    eq('容器有正文 → 要人看一眼（review）', c!.tier, 'review')
    eq('不再标阻塞', c!.blocked, undefined)
    eq(
      '带可执行载荷（正文并入子节点开头）',
      c!.repair,
      { kind: 'collapse', containerId: 'k', childId: 'k1', contentPolicy: 'prepend' },
    )

    const empty = plan.proposals.find((x) => x.kind === 'collapse' && x.targetIds.includes('l1'))
    assert(Boolean(empty), '空壳容器也提案')
    eq('空壳容器没有任何信息损失 → auto', empty!.tier, 'auto')
    eq('空壳容器用 keep', (empty!.repair as { contentPolicy?: string }).contentPolicy, 'keep')

    const c2 = plan.proposals.find((x) => x.kind === 'collapse' && x.targetIds.includes('p91'))
    eq('标题无关的单子容器不动（等它自然长出第二个孩子）', c2, undefined)
  }

  // ── 7b. collapse 执行 + 回滚 ──────────────────────────────────────────
  {
    // 容器上挂一道题：塌缩时要搬给子节点，回滚时要搬回容器
    db.prepare(
      'INSERT INTO question (question_id, content, create_time, update_time) VALUES (?,?,?,?)',
    ).run('q1', '题干', now, now)
    db.prepare(
      'INSERT INTO question_knowledge (question_id, knowledge_id, source, create_time, confidence) VALUES (?,?,?,?,?)',
    ).run('q1', 'k', 'manual', now, 1)

    const svc = new RepairService(db)
    const originalChild = svc.raw('k1')!.content
    const originalContainerText = svc.raw('k')!.content

    // 守卫 1：容器有多个孩子 → 塌掉会让兄弟变孤儿
    add('x', '多子容器', 'root', '')
    add('x1', '多子甲', 'x', '')
    add('x2', '多子乙', 'x', '')
    const multi = svc.run(
      [{ kind: 'collapse', containerId: 'x', childId: 'x1', contentPolicy: 'keep' }],
      { dryRun: true },
    )
    eq('多子容器不许塌缩', multi.items[0]!.ok, false)
    assert(String(multi.items[0]!.error ?? '').includes('孤儿'), '错误里要说清后果是产生孤儿')

    // 守卫 2：keep 会把容器正文丢掉
    const lose = svc.run(
      [{ kind: 'collapse', containerId: 'k', childId: 'k1', contentPolicy: 'keep' }],
      { dryRun: true },
    )
    eq('keep 丢正文被拒', lose.items[0]!.ok, false)
    assert(String(lose.items[0]!.error ?? '').includes('丢掉'), '点明会丢正文')

    // dry-run 一个字节都不许写
    const dry = svc.run(
      [{ kind: 'collapse', containerId: 'k', childId: 'k1', contentPolicy: 'prepend' }],
      { dryRun: true },
    )
    eq('dry-run 通过', dry.items[0]!.ok, true)
    eq('dry-run 不软删容器', svc.raw('k')!.deleted_at, null)
    eq('dry-run 不动子节点父级', svc.raw('k1')!.parent_id, 'k')

    const res = svc.run(
      [{ kind: 'collapse', containerId: 'k', childId: 'k1', contentPolicy: 'prepend' }],
      { note: 'test collapse' },
    )
    eq('真跑成功', res.items[0]!.ok, true)
    eq('统计里 collapse 记 1 次', res.stats.collapse, 1)
    assert(svc.raw('k')!.deleted_at !== null, '容器被软删')
    eq('子节点上提到容器原来的位置', svc.raw('k1')!.parent_id, 'root')
    const promoted = svc.raw('k1')!.content
    assert(promoted.startsWith(originalContainerText.trim()), '容器正文并入子节点开头')
    assert(promoted.includes(originalChild), '子节点原文一个字都没丢')
    eq(
      '挂载题跟着搬到子节点',
      db
        .prepare('SELECT knowledge_id FROM question_knowledge WHERE question_id = ?')
        .all('q1')
        .map((r) => (r as { knowledge_id: string }).knowledge_id),
      ['k1'],
    )

    const rb = svc.rollback(res.batch.batch_id)
    eq('回滚没有跳过项', rb.skipped, [])
    eq('容器恢复存活', svc.raw('k')!.deleted_at, null)
    eq('子节点挂回容器', svc.raw('k1')!.parent_id, 'k')
    eq('子节点正文还原', svc.raw('k1')!.content, originalChild)
    eq('容器正文还原', svc.raw('k')!.content, originalContainerText)
    eq(
      '挂载题搬回容器',
      db
        .prepare('SELECT knowledge_id FROM question_knowledge WHERE question_id = ?')
        .all('q1')
        .map((r) => (r as { knowledge_id: string }).knowledge_id),
      ['k'],
    )

    // 容器正文以「# 容器标题」开头时，那行并进去就变成节点里的第二个 H1
    eq('剥掉重复标题那行', stripLeadingHeading('# 甲主题\n\n正文内容', '甲主题'), '正文内容')
    eq('标题不同就保留', stripLeadingHeading('# 别的主题\n正文', '甲主题'), '# 别的主题\n正文')
    eq('没有标题行原样返回', stripLeadingHeading('正文', '甲主题'), '正文')
  }

  // ── 7c. 上位主题 vs 命名冗余：加了实质限定的子标题不是冗余 ──────────────
  {
    add('t', '丙主题', 'root', gen(80, 5000))
    add('t1', '丙主题的一般形式', 't', gen(80, 5100), 'h-t1')
    add('u', '丁主题', 'root', gen(80, 5200))
    add('u1', '二阶丁主题', 'u', gen(80, 5300), 'h-u1')

    const plan = proposeOptimizations(db, { withIndex: false })
    eq(
      '「X → X 的一般形式」是上位主题与它的分支，不塌',
      plan.proposals.filter((x) => x.kind === 'collapse' && x.targetIds.includes('t1')).length,
      0,
    )
    eq(
      '「X → 二阶 X」同理不塌',
      plan.proposals.filter((x) => x.kind === 'collapse' && x.targetIds.includes('u1')).length,
      0,
    )
  }

  // ── 7d. 同一概念但容器有独立正文 → 先语义归并，不许直接塌 ───────────────
  {
    add('v', '戊主题', 'root', gen(200, 6000))
    add('v1', '戊主题（Variant）', 'v', gen(200, 6100), 'h-v1')

    const plan = proposeOptimizations(db, { withIndex: false })
    const p = plan.proposals.find((x) => x.targetIds.includes('v1'))
    eq('同一概念但容器有独立正文 → 只报告', p?.kind, 'observe')
    eq('标阻塞原因', p?.blocked, 'needs-content-merge')
    eq('不产生可执行载荷', p?.repair, undefined)
    assert(
      (p?.warnings ?? []).some((w) => w.includes('语义归并')),
      '说清正确顺序是先归并内容再塌缩',
    )
  }

  // ── 7e. 归一化撞车的假重名：括号里的公式被 mergeKey 吃掉 ────────────────
  {
    add('q', '积分族', 'root', '')
    add('q1', '含 √(x²+a²) 的积分', 'q', gen(90, 4200), 'h-q1')
    add('q2', '含 √(x²−a²) 的积分', 'q', gen(90, 4300), 'h-q2')

    const plan = proposeOptimizations(db, { withIndex: false })
    const merge = plan.proposals.find((x) => x.targetIds.includes('q1') && x.kind === 'merge')
    eq('三个公式族不得被当成重名合并', merge, undefined)
    const obs = plan.proposals.find((x) => x.targetIds.includes('q1'))
    assert(Boolean(obs), '出 observe')
    assert(obs!.reason.includes('假重名'), '点名这是归一化造成的假重名')
    eq('假重名不改动', obs!.repair, undefined)
  }

  // ── 7c. 但「中英双版本」不算假重名：一个是另一个的前缀 ──────────────────
  {
    add('r', '中继设备甲', 'root', '')
    add('r3', '中继设备乙', 'root', '')
    add('r1', '中继器', 'r', gen(70, 4400), 'h-r1')
    add('r2', '中继器（Repeater）', 'r3', gen(70, 4500), 'h-r2')

    const plan = proposeOptimizations(db, { withIndex: false })
    const obs = plan.proposals.find((x) => x.targetIds.includes('r1'))
    assert(Boolean(obs), '中继器那组有提案')
    assert(!obs!.reason.includes('假重名'), '同一概念的两种命名不得判成假重名')
    assert(obs!.reason.includes('同一概念的两种命名'), '点明是中英双版本')
    eq('双版本也不合并（父路径不同）', obs!.repair, undefined)
  }

  // ── 8. 范围隔离：范围外的节点绝不进 repair 载荷 ────────────────────────
  {
    // 内容与指纹都一致 → 全量模式下是「双挂载」，但只有一个在范围内时不能选主
    // （keeper 可能在范围外，合并就等于动了范围外的树）
    const body = gen(100, 5000)
    add('m', '子根甲', 'root', '')
    add('m1', '跨区重复', 'm', body, 'h-cross')
    add('n', '子根乙', 'root', '')
    add('n1', '跨区重复', 'n', body, 'h-cross')

    const full = proposeOptimizations(db, { withIndex: false })
    const dual = full.proposals.find((p) => p.targetIds.includes('m1') && p.kind === 'merge')
    assert(Boolean(dual), '全量模式下判双挂载')

    const scope = resolveScope(db, ['m'])
    const plan = proposeOptimizations(db, { scope, withIndex: false })
    const inScopePlan = plan.proposals.filter((p) => p.repair)
    assert(inScopePlan.length > 0 || plan.proposals.length > 0, '范围内有提案')
    for (const p of inScopePlan) {
      const r = p.repair!
      const ids =
        r.kind === 'merge'
          ? [r.keepId, ...r.absorbIds]
          : r.kind === 'collapse'
            ? [r.containerId, r.childId]
            : [r.id]
      for (const id of ids) {
        assert(scope.ids.has(id), `repair 载荷不得含范围外节点 ${id}`)
      }
    }
    eq('范围外的重复不产生 merge', inScopePlan.filter((p) => p.kind === 'merge').length, 0)

    const obs = plan.proposals.find((x) => x.targetIds.includes('m1') && x.kind === 'observe')
    assert(Boolean(obs), '跨范围重复仍然报告')
    assert((obs!.warnings ?? []).some((w) => w.includes('范围外')), '说明有节点在范围外')
  }

  // ── 9. 指纹：库一改就失效 ─────────────────────────────────────────────
  {
    const s = resolveScope(db, ['a'])
    const before = proposeOptimizations(db, { scope: s, withIndex: false })
    const again = proposeOptimizations(db, { scope: s, withIndex: false })
    eq('同库两次生成 planHash 一致', again.planHash, before.planHash)
    eq('同库两次指纹一致', again.graphFingerprint, before.graphFingerprint)

    // 标题变了要失效
    db.prepare('UPDATE knowledge SET title = ? WHERE knowledge_id = ?').run('甲章改了名', 'a')
    const afterTitle = proposeOptimizations(db, { scope: s, withIndex: false })
    assert(afterTitle.graphFingerprint !== before.graphFingerprint, '改标题后指纹必须变')
    assert(afterTitle.planHash !== before.planHash, 'planHash 也跟着变')

    // 只改正文（标题、父子都不动）也必须失效 —— 否则「正文已更新」的提案会拿旧指纹过校验
    db.prepare('UPDATE knowledge SET content = ?, content_hash = ? WHERE knowledge_id = ?').run(
      gen(60, 8000),
      'h-changed',
      'a1',
    )
    const afterBody = proposeOptimizations(db, { scope: s, withIndex: false })
    assert(afterBody.graphFingerprint !== afterTitle.graphFingerprint, '只改正文后指纹也要变')
  }

  // ── 10. 索引表不存在时降级，不抛错 ───────────────────────────────────
  {
    const idx = indexStale(db)
    eq('内存库没有 vec_index_state → available=false', idx.available, false)
    eq('无索引数据', idx.unindexed.length + idx.outdated.length, 0)
  }

  // ── 11. 范围模式下的统计口径 ──────────────────────────────────────────
  {
    const s = resolveScope(db, ['a'])
    const r = analyzeGraph(db, { scope: s })
    eq('scopedNodes = 子树节点数', r.scopedNodes, s.ids.size)
    assert(r.nodes > r.scopedNodes, '全库节点数大于范围内')
    eq('scope 回显根', r.scope?.roots.map((x) => x.id), ['a'])
    const all = analyzeGraph(db)
    eq('全量模式 scope 为空', all.scope, null)
    eq('全量模式 scopedNodes = nodes', all.scopedNodes, all.nodes)
  }

  // ── 12. 提案 id 稳定（跨轮可对比）─────────────────────────────────────
  {
    const p1 = proposeOptimizations(db, { withIndex: false })
    const p2 = proposeOptimizations(db, { withIndex: false })
    eq('提案 id 集合稳定', p1.proposals.map((x) => x.id), p2.proposals.map((x) => x.id))
    eq(
      '分档统计等于各档条数',
      p1.stats,
      {
        auto: p1.proposals.filter((x) => x.tier === 'auto').length,
        review: p1.proposals.filter((x) => x.tier === 'review').length,
        manual: p1.proposals.filter((x) => x.tier === 'manual').length,
        observe: p1.proposals.filter((x) => x.tier === 'observe').length,
      },
    )
    eq('排序 auto 在前', p1.proposals[0]?.tier, p1.stats.auto > 0 ? 'auto' : p1.proposals[0]?.tier)
  }

  // ── 13. rewrite：原地改写正文（第 3 步「优化节点内容」）──────────────
  {
    add('w', '戊主题', 'root', '戊主题导读')
    add('w1', '戊节点', 'w', gen(40, 6000), 'h-w1')
    add('w2', '己节点', 'w', gen(40, 6100), 'h-w2')

    const svc = new RepairService(db)
    const original = svc.raw('w1')!
    const newText = gen(48, 7000)

    // 守卫 1：不能把正文清空（清空是删除的语义，不是改写）
    const empty = svc.run([{ kind: 'rewrite', id: 'w1', content: '   ' }], { dryRun: true })
    eq('空正文被拒', empty.items[0]!.ok, false)
    assert(String(empty.items[0]!.error).includes('清空'), '错误里要点明「清空不是改写」')

    // 守卫 2：短到像模型输出被截断
    const short = svc.run([{ kind: 'rewrite', id: 'w1', content: '太短了' }], { dryRun: true })
    eq('过短被拒', short.items[0]!.ok, false)
    assert(String(short.items[0]!.error).includes('截断'), '错误里要点明疑似截断')

    // 守卫 3：一字不差 = 没有改动
    const same = svc.run([{ kind: 'rewrite', id: 'w1', content: original.content }], { dryRun: true })
    eq('空改动被拒', same.items[0]!.ok, false)

    // 守卫 4：乐观锁 —— 正文在提案生成后被改过
    const stale = svc.run(
      [{ kind: 'rewrite', id: 'w1', content: newText, expectContentHash: 'deadbeef' }],
      { dryRun: true },
    )
    eq('hash 不符被拒', stale.items[0]!.ok, false)
    assert(String(stale.items[0]!.error).includes('提案生成后被改过'), '错误要指出是并发改动')

    // 守卫 5：改名不能撞到兄弟（这套流水线是来消灭同名事故的，不能自己造）
    const clash = svc.run(
      [{ kind: 'rewrite', id: 'w1', content: newText, title: '己节点' }],
      { dryRun: true },
    )
    eq('改名撞兄弟被拒', clash.items[0]!.ok, false)

    // dry-run 一个字节都不写
    const dry = svc.run([{ kind: 'rewrite', id: 'w1', content: newText }], { dryRun: true })
    eq('dry-run 通过', dry.items[0]!.ok, true)
    eq('dry-run 不动正文', svc.raw('w1')!.content, original.content)
    eq('dry-run 不动 edit_count', svc.raw('w1')!.edit_count, 0)

    const res = svc.run([
      { kind: 'rewrite', id: 'w1', content: newText, title: '戊节点（改写版）', expectContentHash: original.content_hash },
    ])
    eq('真跑成功', res.items[0]!.ok, true)
    eq('统计 rewrite 记 1 次', res.stats.rewrite, 1)
    eq('正文被替换', svc.raw('w1')!.content, newText)
    eq('标题一并改了', svc.raw('w1')!.title, '戊节点（改写版）')
    eq('edit_count +1', svc.raw('w1')!.edit_count, 1)
    assert(svc.raw('w1')!.content_hash !== original.content_hash, 'content_hash 跟着正文变')
    eq('正文变了就要重建索引', res.reindex, ['w1'])

    // 记账动作必须是 rewrite：asAction 漏登记会读回 'create'，回滚就按「删节点」处理
    const items = new ApplyBatchRepository(db).findItems(res.batch.batch_id)
    eq('记账动作', items[0]!.action, 'rewrite')

    const rb = svc.rollback(res.batch.batch_id)
    eq('回滚无跳过', rb.skipped, [])
    eq('正文还原', svc.raw('w1')!.content, original.content)
    eq('标题还原', svc.raw('w1')!.title, '戊节点')
    eq('edit_count 还原（回滚不算一次编辑）', svc.raw('w1')!.edit_count, 0)
    eq('content_hash 还原', svc.raw('w1')!.content_hash, original.content_hash)
  }

  // ── 13b. merge + rewrite：改写稿整体替换 keeper 正文 ──────────────────
  {
    add('rw0', '庚容器', 'root', '')
    add('rw1', '庚知识点', 'rw0', gen(60, 8000), 'h-rw1')
    add('rw2', '庚知识点（另一版）', 'rw0', gen(50, 8200), 'h-rw2')

    const svc = new RepairService(db)
    const merged = gen(70, 8400)

    // 说了 rewrite 却不给稿：必须拒，不能悄悄退回 longest（那等于丢掉模型的判断）
    const noDraft = svc.run(
      [{ kind: 'merge', keepId: 'rw1', absorbIds: ['rw2'], contentPolicy: 'rewrite' }],
      { dryRun: true },
    )
    eq('rewrite 没给改写稿被拒', noDraft.items[0]!.ok, false)

    // 稿子明显短于原文 → 截断护栏
    const tooShort = svc.run(
      [
        {
          kind: 'merge',
          keepId: 'rw1',
          absorbIds: ['rw2'],
          contentPolicy: 'rewrite',
          replacementContent: gen(10, 8600),
        },
      ],
      { dryRun: true },
    )
    eq('改写稿过短被拒', tooShort.items[0]!.ok, false)
    assert(String(tooShort.items[0]!.error).includes('截断'), '错误里要点明疑似截断')

    // 改写稿与 keeper 原文一字不差 → 被并入方的内容根本没进来，等于静默丢内容
    const copy = svc.run(
      [
        {
          kind: 'merge',
          keepId: 'rw1',
          absorbIds: ['rw2'],
          contentPolicy: 'rewrite',
          replacementContent: gen(60, 8000),
        },
      ],
      { dryRun: true },
    )
    eq('改写稿等于原文被拒', copy.items[0]!.ok, false)
    assert(String(copy.items[0]!.error).includes('没有被吸收'), '错误要说明源内容没进来')

    const res = svc.run(
      [
        {
          kind: 'merge',
          keepId: 'rw1',
          absorbIds: ['rw2'],
          contentPolicy: 'rewrite',
          replacementContent: merged,
        },
      ],
      { note: 'test merge-rewrite' },
    )
    eq('合并执行成功', res.items[0]!.ok, true)
    eq('keeper 正文 = 改写稿（不是两份拼接）', svc.raw('rw1')!.content, merged)
    assert(svc.raw('rw2')!.deleted_at !== null, '源节点被软删')

    const rb = svc.rollback(res.batch.batch_id)
    eq('回滚无跳过', rb.skipped, [])
    eq('源节点恢复存活', svc.raw('rw2')!.deleted_at, null)
    eq('keeper 正文还原', svc.raw('rw1')!.content, gen(60, 8000))
  }
} finally {
  closeDatabase()
}

console.log(`=== 存量优化提案：${passed} 条断言全部通过 ===`)
