// LLM 逐层结构判断的测试（mock chat，不联网）。
// 运行：npx tsx scripts/test-optimize-refine.ts
//
// 重点：
//   1. 层号语义：1 = 范围根本身，2 = 直接子节点；叶子层返回空且有提示
//   2. 多子容器报 collapse 必须转 manual（塌掉会丢分支）
//   3. 容器有实质正文 → observe + needs-content-merge（与启发式层同一条护栏）
//   4. 子节点编号 / 容器编号的幻觉必须拦

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'
import { containersAtLevel, sanitizeDecisions, refineLevel } from '../../packages/core/src/ingest/kg-llm-refine.js'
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
const add = (id: string, title: string, parent: string | null, content: string): void => {
  const t = `2026-01-01 00:00:${String(tick++).padStart(2, '0')}`
  db.prepare(
    'INSERT INTO knowledge (knowledge_id,title,content,parent_id,content_hash,create_time,update_time) VALUES (?,?,?,?,?,?,?)',
  ).run(id, title, content, parent, `${id}-h`, t, t)
}
const gen = (n: number, off: number): string =>
  Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + off + i)).join('')

add('r', '计算机网络', null, '总纲')
add('a', '数据链路层', 'r', gen(200, 0)) // 有正文的单子容器
add('a1', '差错控制', 'a', gen(100, 200)) // 叶子
add('k', '拓扑结构', null, '') // 空壳容器：该塌
add('k1', '拓扑结构（Topology）', 'k', gen(100, 400))
add('m', '介质访问控制', null, gen(300, 600)) // 多子容器
add('m1', '随机访问介质访问控制', 'm', gen(100, 900))
add('m2', '载波监听', 'm', gen(100, 1100))
add('p', '流量控制', null, gen(200, 1300)) // 有实质正文、单子：不能直接塌
add('p1', '流量控制机制', 'p', gen(100, 1500))

const scope = resolveScope(db, ['r'])
const scopeAll = resolveScope(db, ['r', 'k', 'm', 'p'])
const res = (obj: unknown): { content: string; finish_reason: string; truncated: boolean } => ({
  content: JSON.stringify(obj),
  finish_reason: 'stop',
  truncated: false,
})

try {
  // ── 1. 层号语义 ──────────────────────────────────────────────────────
  {
    const l1 = containersAtLevel(db, scopeAll, 1)
    eq('第 1 层容器（有子节点的根）', l1.map((c) => c.container.id).sort(), ['k', 'm', 'p', 'r'])

    const l2 = containersAtLevel(db, scopeAll, 2)
    eq('第 2 层容器（r 的子里有子的）', l2.map((c) => c.container.id).sort(), ['a'])

    const l3 = containersAtLevel(db, scopeAll, 3)
    eq('第 3 层没有容器', l3.length, 0)

    const scoped = containersAtLevel(db, scope, 1)
    eq('--scope r 时只看 r', scoped.map((c) => c.container.id), ['r'])
    eq('r 的子节点', scoped[0]!.children.map((c) => c.id), ['a'])
  }

  // ── 2. sanitizeDecisions 的三类幻觉 ─────────────────────────────────
  {
    const cs = containersAtLevel(db, scopeAll, 1)
    const r = sanitizeDecisions(
      [
        { no: 1, action: 'collapse', child: 1, reason: '编号 1 是 r，子 1 是 a' },
        { no: 9, action: 'collapse', child: 1, reason: '容器编号不存在' },
        { no: 3, action: 'collapse', child: 5, reason: '子节点编号不存在' },
        { no: 2, action: 'collapse', child: 1, reason: 'k → k1' },
        { no: 2, action: 'collapse', child: 1, reason: '同一容器重复认领' },
        { no: 4, action: 'none', reason: '不该塌' },
      ],
      cs,
    )
    eq('有效判断数', r.decisions.length, 2)
    eq('第一容器', cs[0]!.container.id, 'r')
    eq('none 不产出', r.decisions.some((d) => d.containerId === 'p'), false)
    assert(r.dropped.some((d) => d.includes('容器编号')), '容器编号幻觉要留痕')
    assert(r.dropped.some((d) => d.includes('子节点编号')), '子节点编号幻觉要留痕')
    assert(r.dropped.some((d) => d.includes('只保留第一条')), '重复认领要留痕')
  }

  // ── 3. 端到端：四种结构判断 → 四种归宿 ───────────────────────────────
  {
    const chat: ChatFn = async (_cfg, msgs) => {
      const user = String(msgs[1]?.content ?? '')
      assert(user.includes('第 N 层容器'), '要给模型看容器清单')
      return res({
        decisions: [
          { no: 1, action: 'none', reason: '计算机网络是上位主题' },
          { no: 2, action: 'collapse', child: 1, reason: '空壳，子节点就是它' },
          { no: 3, action: 'collapse', child: 1, reason: '介质访问控制是个分类' },
          { no: 4, action: 'collapse', child: 1, reason: '同一概念的两种写法' },
        ],
      })
    }
    const cacheDir = mkdtempSync(join(tmpdir(), 'akg-refine-'))
    const r = await refineLevel(db, {
      scope: scopeAll,
      level: 1,
      chat,
      cfg: { provider: 'deepseek', model: 'mock-refine-1', apiKey: 'test' },
      cacheDir,
    })

    const by = (id: string) => r.plan.proposals.find((p) => p.targetIds.includes(id))
    const pK = by('k')!
    const pM = by('m')!
    const pP = by('p')!

    eq('空壳容器 → auto', pK.tier, 'auto')
    eq('空壳容器载荷', pK.repair, {
      kind: 'collapse',
      containerId: 'k',
      childId: 'k1',
      contentPolicy: 'keep',
    })

    eq('多子容器 → manual', pM.tier, 'manual')
    eq('多子容器阻塞', pM.blocked, 'multiple-children')
    eq('多子容器不给载荷', pM.repair, undefined)

    eq('有实质正文 → observe', pP.tier, 'observe')
    eq('有实质正文阻塞', pP.blocked, 'needs-content-merge')
    assert(
      pP.warnings.some((w) => w.includes('语义归并')),
      '要提示先做语义归并，而不是直接拼接',
    )

    eq('上位主题不产出提案', by('r'), undefined)
    eq('层级记录', r.plan.level, 1)
    eq('容器数记录', r.stats.containers, 4)

    // 缓存：第二次不再调模型
    const r2 = await refineLevel(db, {
      scope: scopeAll,
      level: 1,
      chat: async () => {
        throw new Error('不该再调模型')
      },
      cfg: { provider: 'deepseek', model: 'mock-refine-1', apiKey: 'test' },
      cacheDir,
    })
    eq('缓存复用后提案数一致', r2.plan.proposals.length, r.plan.proposals.length)
    assert(r2.stats.cached === 1, '要报告缓存命中')
    rmSync(cacheDir, { recursive: true, force: true })
  }

  // ── 4. 叶子层：空结果 + 下一层提示 ──────────────────────────────────
  {
    const r = await refineLevel(db, {
      scope: scopeAll,
      level: 3,
      chat: async () => {
        throw new Error('没有容器时不该调模型')
      },
      cfg: { provider: 'deepseek', model: 'mock-refine-2', apiKey: 'test' },
      cacheDir: mkdtempSync(join(tmpdir(), 'akg-refine-empty-')),
    })
    eq('叶子层无提案', r.plan.proposals.length, 0)
    assert(r.warnings.some((w) => w.includes('没有容器')), '要说清为什么没有提案')
  }

  // ── 5. 模型未配置：报错而非退回标题启发式 ───────────────────────────
  {
    let threw = ''
    try {
      await refineLevel(db, {
        scope: scopeAll,
        level: 1,
        chat: async () => res({ decisions: [] }),
        cfg: { provider: 'mock', model: 'mock-model', apiKey: '' },
      })
    } catch (err) {
      threw = (err as Error).message
    }
    assert(threw.includes('不会回退到标题前缀启发式'), `未配置模型必须报错（实际：${threw || '没有报错'}）`)
  }

  // ── 6. 模型输出坏 JSON：抛出并带层号 ────────────────────────────────
  {
    let threw = ''
    try {
      await refineLevel(db, {
        scope: scopeAll,
        level: 1,
        chat: async () => ({ content: '这不是 JSON', finish_reason: 'stop', truncated: false }),
        cfg: { provider: 'deepseek', model: 'mock-refine-3', apiKey: 'test' },
        cacheDir: mkdtempSync(join(tmpdir(), 'akg-refine-bad-')),
      })
    } catch (err) {
      threw = (err as Error).message
    }
    assert(threw.includes('第 1 层结构判断失败'), `坏 JSON 要报错并带层号（实际：${threw || '没有报错'}）`)
  }

  console.log(`\n✓ 全部通过（${passed} 项断言）`)
} finally {
  closeDatabase()
}
