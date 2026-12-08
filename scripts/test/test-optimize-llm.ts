// LLM 判重层的纯逻辑测试（不联网，用 mock chat）。
// 运行：npx tsx scripts/test-optimize-llm.ts
//
// 重点验证「模型说什么都不能直接信」的几道校验：
//   1. 父子同名是结构冗余，必须整组丢弃（混进来会让重复节点变成整层塌缩）
//   2. 同一节点被两组认领 → 后面的组剔除该节点，避免两个 merge 抢同一吸收方
//   3. auto 的判据是「正文字节完全相同」，不是模型给的 confidence
//   4. 范围外的组一律 observe，不许进 repair 载荷
//   5. LLM 不可用时报错退出，绝不回退到字面相似度

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'
import {
  buildTitleInventory,
  sanitizeGroups,
  proposeByLlm,
  renderLine,
} from '../../packages/core/src/ingest/kg-llm-optimize.js'
import { resolveScope } from '../../packages/core/src/ingest/kg-optimizer.js'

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
let tick = 0
const add = (id: string, title: string, parent: string | null, content: string, hash: string): void => {
  // 递增的 create_time：清单按建库顺序排（真实库里就是书的章节顺序），
  // 全用同一个时间戳会让顺序退化成 knowledge_id 字典序
  const t = `2026-01-01 00:00:${String(tick++).padStart(2, '0')}`
  db.prepare(
    'INSERT INTO knowledge (knowledge_id,title,content,parent_id,content_hash,create_time,update_time) VALUES (?,?,?,?,?,?,?)',
  ).run(id, title, content, parent, hash, t, t)
}

const gen = (n: number, offset: number): string =>
  Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + offset + i)).join('')

const X = gen(120, 0)
const Y = gen(120, 300)
const Z = gen(120, 600)
const P = gen(120, 900)
const Q = gen(120, 1200)
const M = gen(120, 1500)
const N = gen(120, 1800)

add('r', '计算机网络', null, '总纲', 'hr')
add('a', '数据链路层', 'r', '本章讲链路层', 'ha')
add('d1', '差错控制', 'a', X, 'h1')
add('d2', '差错控制', 'a', X, 'h1') // 同父同名 + 正文完全一致
add('d3', '介质访问控制', 'a', Y, 'h2')
add('d4', '介质访问控制', 'a', Z, 'h3') // 同名但不同内容
add('d5', '流量控制', 'a', P, 'h4')
add('d6', '流量控制', 'a', Q, 'h5') // 同义但正文不同
add('e', '网络层', 'r', '本章讲网络层', 'he')
add('e1', '路由算法', 'e', M, 'h6')
add('e2', '路由算法', 'e', N, 'h7') // 需要改写才能合并
add('f', '软件工程', null, '另一棵树的根', 'hf') // 第二个顶层根：验证切批
add('f1', '需求分析', 'f', '需求分析正文', 'hf1')
// 改写稿被截断的一组：模型给了稿子但短得不像话
add('g', '物理层', 'r', '本章讲物理层', 'hg')
add('g1', '奈氏准则', 'g', gen(120, 3000), 'hg1')
add('g2', '奈奎斯特定理', 'g', gen(120, 3300), 'hg2')
// 同名容器分处两条分支：合并叶子会让容器变成孤儿，必须先塌缩结构
add('k', '拓扑结构', 'r', '拓扑导读', 'hk')
add('k1', '拓扑结构（Topology）', 'k', gen(200, 2100), 'hk1')
add('n', '拓扑结构', 'r', '另一个同名容器', 'hn')
add('n1', '拓扑结构（Topology）', 'n', gen(80, 2400), 'hn1')

const inv = buildTitleInventory(db)
const no = (id: string): number => inv.byId.get(id)!.no
const res = (obj: unknown): { content: string; finish_reason: string; truncated: boolean } => ({
  content: JSON.stringify(obj),
  finish_reason: 'stop',
  truncated: false,
})

try {
  // ── 1. 清单结构 ──────────────────────────────────────────────────────
  {
    eq('清单节点数', inv.entries.length, 20)
    eq('DFS 第一项是根', inv.entries[0]!.title, '计算机网络')
    eq('根的层级', inv.entries[0]!.depth, 1)
    eq('子的层级', inv.byId.get('a')!.depth, 2)
    eq('孙的层级', inv.byId.get('d1')!.depth, 3)
    eq('父序号回指', inv.byId.get('d1')!.parentNo, inv.byId.get('a')!.no)
    eq('子节点计数', inv.byId.get('a')!.childCount, 6)
    eq('正文字数', inv.byId.get('d1')!.chars, 120)
    assert(renderLine(inv.byId.get('r')!).startsWith(`[${no('r')}] 计算机网络`), '根不缩进')
    assert(renderLine(inv.byId.get('a')!).startsWith(`  [${no('a')}] 数据链路层`), '第二层两个空格')
    assert(renderLine(inv.byId.get('d1')!).startsWith(`    [${no('d1')}]`), '第三层四个空格')
    assert(inv.text.split('\n').length === 20, '清单行数 = 节点数')
  }

  // ── 2. 范围只做标记，不缩小清单 ───────────────────────────────────────
  {
    const scope = resolveScope(db, ['a'])
    const scoped = buildTitleInventory(db, scope)
    eq('范围模式下清单仍是全库', scoped.entries.length, 20)
    eq('根在范围外', scoped.byId.get('r')!.inScope, false)
    eq('范围内节点', scoped.byId.get('d1')!.inScope, true)
    assert(scoped.text.includes('[范围外]'), '范围外节点要带标记')
    assert(scoped.byId.get('r')!.inScope === false, '范围外节点仍出现在清单里（判重要看全库）')
  }

  // ── 3. 批量切分只在顶层根边界 ────────────────────────────────────────
  {
    const tight = buildTitleInventory(db, undefined, 120)
    assert(tight.batches.length >= 2, '上限很小的时候要切批')
    const flat = tight.batches.flat()
    eq('切批不丢节点', flat.length, 20)
    assert(tight.warnings.length > 0, '切批要留 warning（跨批重复看不到）')
  }

  // ── 4. sanitizeGroups 的四类丢弃 ─────────────────────────────────────
  {
    const raw = [
      { no: [no('d1'), no('d2')], relation: 'same', reason: '同父同名同正文' },
      { no: [no('a'), no('d1')], relation: 'same', reason: '父子同名' },
      { no: [999], relation: 'same', reason: '幻觉序号' },
      { no: [no('d1'), no('d3')], relation: 'same', reason: '争抢 d1' },
      { no: [no('d3'), no('d4')], relation: 'same', reason: '合法' },
      { no: [no('d5'), no('d6')], relation: 'variant', reason: '两者不同，不报告' },
    ]
    const r = sanitizeGroups(raw, inv)
    eq('通过的组数', r.groups.length, 2)
    eq('第一组', r.groups[0]!.ids, ['d1', 'd2'])
    eq('父子组被丢', r.dropped.some((d) => d.includes('父子关系')), true)
    eq('幻觉序号被丢', r.dropped.some((d) => d.includes('不足 2 个')), true)
    eq('自述不构成重复的被丢', r.dropped.some((d) => d.includes('自述不构成重复')), true)
    eq('争抢组被丢弃', r.dropped.some((d) => d.includes('已被前面的组认领')), true)
    eq('被认领的节点只进第一组', r.groups.filter((g) => g.ids.includes('d1')).length, 1)
  }

  // ── 5. 字符串 id 不被误当成序号 ──────────────────────────────────────
  {
    const r = sanitizeGroups([{ no: ['d1', 'd2'], relation: 'same', reason: '混用 id' }], inv)
    eq('字符串 id 解析', r.groups[0]?.ids ?? [], ['d1', 'd2'])
    const bad = sanitizeGroups([{ no: ['kn_12'], relation: 'same' }], inv)
    eq('不存在的 id 不按数字猜', bad.groups.length, 0)
  }

  // ── 6. 范围外的组只报告 ──────────────────────────────────────────────
  {
    const scope = resolveScope(db, ['a'])
    const crossChat: ChatFn = async (_cfg, msgs) => {
      const user = String(msgs[1]?.content ?? '')
      if (user.includes('【知识树标题清单】')) {
        return res({
          duplicates: [
            { no: [no('d1'), no('e1')], relation: 'cross_parent', reason: '同一份内容挂在两棵树' },
          ],
        })
      }
      return res({
        verdicts: [
          {
            ids: ['d1', 'e1'],
            relation: 'same',
            keep: 'd1',
            policy: 'longest',
            confidence: 'high',
            reason: '正文讲的是同一件事',
          },
        ],
      })
    }
    const r6 = await proposeByLlm(db, {
      chat: crossChat,
      cfg: { provider: 'deepseek', model: 'mock-scope-1', apiKey: 'test' },
      cacheDir: mkdtempSync(join(tmpdir(), 'akg-opt-llm-scope-')),
      scope,
    })
    eq('跨范围组降为 observe', r6.plan.proposals[0]?.tier, 'observe')
    eq('范围外不许带执行载荷', r6.plan.proposals[0]!.repair, undefined)
    assert(
      r6.plan.proposals[0]!.reason.includes('范围外'),
      '理由要点明是范围外，不是「模型判错」',
    )
  }

  // ── 7. 端到端：五组裁决 → 四档 ───────────────────────────────────────
  // 改写稿 140 字 > 原文最长 120 字：过得了 60% 咨询线，可执行
  const MERGED = `# 路由算法\n\n${gen(140, 2700)}`
  let dedupCalls = 0
  let verdictCalls = 0
  const chat: ChatFn = async (_cfg, msgs) => {
    const user = String(msgs[1]?.content ?? '')
    if (user.includes('【知识树标题清单】')) {
      dedupCalls++
      return res({
        duplicates: [
          { no: [no('d1'), no('d2')], relation: 'same', reason: '同父同名，正文一致' },
          { no: [no('d3'), no('d4')], relation: 'same', reason: '都叫介质访问控制' },
          { no: [no('d5'), no('d6')], relation: 'variant', reason: '同一概念两版叙述' },
          { no: [no('e1'), no('e2')], relation: 'same', reason: '都叫路由算法' },
          { no: [no('g1'), no('g2')], relation: 'variant', reason: '中英不同译名，其实是同一条准则' },
          { no: [no('k1'), no('n1')], relation: 'variant', reason: '容器副本下的两份同名内容' },
          { no: [no('a'), no('d1')], relation: 'same', reason: '父子同名（应被丢弃）' },
        ],
      })
    }
    verdictCalls++
    if (user.includes('id：d1')) {
      return res({
        verdicts: [
          {
            ids: ['d1', 'd2'],
            relation: 'same',
            keep: 'd1',
            policy: 'longest',
            confidence: 'high',
            reason: '正文逐字相同',
          },
        ],
      })
    }
    if (user.includes('id：d3')) {
      return res({
        verdicts: [
          {
            ids: ['d3', 'd4'],
            relation: 'distinct',
            keep: '',
            policy: 'longest',
            rename: { d4: '介质访问控制（CSMA/CD）' },
            confidence: 'high',
            reason: '一个是抽象机制，一个是具体协议族',
          },
        ],
      })
    }
    if (user.includes('id：d5')) {
      return res({
        verdicts: [
          {
            ids: ['d5', 'd6'],
            relation: 'variant',
            keep: 'd5',
            policy: 'longest',
            confidence: 'high',
            reason: '同一概念的两种叙述，d5 更全',
          },
        ],
      })
    }
    if (user.includes('id：k1')) {
      return res({
        verdicts: [
          {
            ids: ['k1', 'n1'],
            relation: 'same',
            keep: 'k1',
            policy: 'longest',
            confidence: 'high',
            reason: '同一概念，长的那份已涵盖短文',
          },
        ],
      })
    }
    if (user.includes('id：g1')) {
      return res({
        verdicts: [
          {
            ids: ['g1', 'g2'],
            relation: 'variant',
            keep: 'g1',
            policy: 'rewrite',
            // 只有 12 字：原文 120 字，硬下限 42 字 → 必须判成截断
            merged_content: gen(12, 3600),
            confidence: 'high',
            reason: '同一准则的两种译名，需要合成一版',
          },
        ],
      })
    }
    return res({
      verdicts: [
        {
          ids: ['e1', 'e2'],
          relation: 'same',
          keep: 'e1',
          policy: 'rewrite',
          merged_content: MERGED,
          confidence: 'high',
          reason: '两版叙述需要改写成一版',
        },
      ],
    })
  }

  const cacheDir = mkdtempSync(join(tmpdir(), 'akg-opt-llm-'))
  const r = await proposeByLlm(db, {
    chat,
    cfg: { provider: 'deepseek', model: 'mock-chat-1', apiKey: 'test' },
    cacheDir,
  })

  eq('标题层一组', r.stats.titleGroups, 6)
  eq('正文裁决六组', r.stats.verified, 6)
  eq('父子组被丢弃', r.plan.dropped.some((d) => d.includes('父子关系')), true)

  const byId = (id: string) => r.plan.proposals.find((p) => p.targetIds.includes(id))!
  const p12 = byId('d1')
  const p34 = byId('d3')
  const p56 = byId('d5')
  const pE = byId('e1')
  const pG = byId('g1')

  eq('hash 相同 + longest → auto', p12.tier, 'auto')
  eq('auto 的载荷', p12.repair, { kind: 'merge', keepId: 'd1', absorbIds: ['d2'], contentPolicy: 'longest' })

  eq('不同概念 → manual（改名需人确认）', p34.tier, 'manual')
  eq('改名建议进载荷', p34.repair, { kind: 'rename', id: 'd4', title: '介质访问控制（CSMA/CD）' })

  eq('hash 不同 + longest → review（不能进 auto）', p56.tier, 'review')
  assert(p56.evidence.identicalHash === false, 'evidence 要留「字节不同」这个事实')

  // 改写稿够长 → 可执行（review），载荷带上整段改写内容
  eq('改写稿够长 → review', pE.tier, 'review')
  eq('改写合并的可执行载荷', pE.repair, {
    kind: 'merge',
    keepId: 'e1',
    absorbIds: ['e2'],
    contentPolicy: 'rewrite',
    replacementContent: MERGED,
  })
  eq('够长就不算阻塞', pE.blocked, undefined)
  assert(
    String((pE.evidence as { mergedContent?: string }).mergedContent ?? '').includes('路由算法'),
    '合并稿同时留在证据里（审阅稿要能直接看）',
  )

  // 改写稿被截断 → manual，且**不给**载荷（短稿落库就是丢内容）
  eq('改写稿被截断 → manual', pG.tier, 'manual')
  eq('截断的组不给执行载荷', pG.repair, undefined)
  eq('截断阻塞标记', pG.blocked, 'needs-content-rewrite')
  assert(pG.reason.includes('截断'), '理由要点明是截断而不是「模型判错」')
  assert(
    pG.warnings.some((w) => w.includes('longest/union')),
    '要给出替代路径（机械合并或人工处理）',
  )

  // 同名容器分处两条分支：不允许直接合并叶子，必须先塌缩结构
  const pK = byId('k1')
  eq('父容器同名 → manual', pK.tier, 'manual')
  eq('父容器同名 → 阻塞标记', pK.blocked, 'needs-container-collapse')
  eq('阻塞时不给执行载荷', pK.repair, undefined)
  assert(pK.reason.includes('同名副本'), '理由要点明是父容器同名，不是模型判错')

  eq('分档统计', r.plan.stats, { auto: 1, review: 2, manual: 3, observe: 0 })
  eq('指纹非空', typeof r.plan.graphFingerprint === 'string' && r.plan.graphFingerprint.length > 0, true)
  assert(r.plan.planHash.length > 0, 'planHash 必须生成（apply 靠它确认）')

  // ── 8. 缓存：第二次同样输入不再调模型 ────────────────────────────────
  {
    const before = { dedupCalls, verdictCalls }
    const r2 = await proposeByLlm(db, {
      chat,
      cfg: { provider: 'deepseek', model: 'mock-chat-1', apiKey: 'test' },
      cacheDir,
    })
    eq('第二次不再调标题判重', dedupCalls, before.dedupCalls)
    eq('第二次不再调正文裁决', verdictCalls, before.verdictCalls)
    eq('缓存复用后提案数不变', r2.plan.proposals.length, r.plan.proposals.length)
    assert(r2.stats.cached > 0, '要报告缓存命中数')
  }

  // ── 9. --only-title 只出报告，不给可执行载荷 ─────────────────────────
  {
    const r3 = await proposeByLlm(db, {
      chat,
      cfg: { provider: 'deepseek', model: 'mock-chat-2', apiKey: 'test' },
      cacheDir: mkdtempSync(join(tmpdir(), 'akg-opt-llm-title-')),
      onlyTitle: true,
    })
    eq('全部 observe', r3.plan.stats.auto + r3.plan.stats.review + r3.plan.stats.manual, 0)
    eq('不出 repair 载荷', r3.plan.proposals.every((p) => p.repair === undefined), true)
  }

  // ── 10. LLM 未配置：报错而不是退回字面阈值 ──────────────────────────
  {
    let threw = ''
    try {
      await proposeByLlm(db, {
        chat,
        cfg: { provider: 'mock', model: 'mock-model', apiKey: '' },
      })
    } catch (err) {
      threw = (err as Error).message
    }
    assert(threw.includes('不会回退到字面相似度'), `未配置模型必须报错（实际：${threw || '没有报错'}）`)
  }

  // ── 11. 模型交白卷 → 不产出该批提案，但要有 warning ─────────────────
  {
    const emptyChat: ChatFn = async () => ({ content: '', finish_reason: 'stop', truncated: false })
    const r4 = await proposeByLlm(db, {
      chat: emptyChat,
      cfg: { provider: 'deepseek', model: 'mock-chat-3', apiKey: 'test' },
      cacheDir: mkdtempSync(join(tmpdir(), 'akg-opt-llm-empty-')),
    })
    eq('空正文不产出提案', r4.plan.proposals.length, 0)
    assert(r4.warnings.some((w) => w.includes('标题判重失败')), '失败要留 warning，不能静默')
  }

  rmSync(cacheDir, { recursive: true, force: true })
  console.log(`\n✓ 全部通过（${passed} 项断言）`)
} finally {
  closeDatabase()
}
