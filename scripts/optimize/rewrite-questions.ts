// 用新生成的计划**原地更新**库里已有的题（按 source_detail 精确匹配）
//
// 用法：
//   npx tsx scripts/rewrite-questions.ts --plan .cache/ch1-v4.json [--apply] [--db path]
//
// 为什么不走 `applyUnifiedPlan`：
//   题干/解析一改，`content_hash` 就变了，查重认不出来，整批会**新建**一份，
//   库里从此有两套第一章（真实发生过：视觉重转录把 58 题又插了一遍）。
//   这里是「同一道题换个更好的转录」，匹配键必须是 `source_detail`——
//   它由「书名 · 章 / 节 · 分组 第 NN 题」拼成，重跑稳定。
//
// 只写**真的不一样**的字段：值没变的字段进 patch 只会白留一条 revision。
// 默认 dry-run；`--apply` 后每题回读比对（写入不变量：写完必须能读回同样的值）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { closeDatabase, openDatabase } from '../../packages/core/src/db/connection.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import type { UnifiedPlan } from '../../packages/core/src/ingest/unified.js'

interface Args {
  dbPath: string
  planPath: string
  apply: boolean
  /** 只打印前 N 条差异明细 */
  show: number
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const planPath = get('plan')
  if (!planPath) throw new Error('必须给 --plan <json>（know-ingest --save-plan 的产物）')
  return {
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    planPath,
    apply: argv.includes('--apply'),
    show: Number(get('show') ?? 3),
  }
}

/** 只比这几个字段：其余（difficulty / needs_review）是派生物，重算不具可比性 */
const FIELDS = ['content', 'options', 'answer', 'analysis'] as const

const norm = (v: unknown): string => {
  if (v === null || v === undefined) return ''
  if (Array.isArray(v)) {
    return JSON.stringify(
      v.map((x) =>
        typeof x === 'string' ? x.replace(/\s+/g, '') : `${x?.key ?? ''}${x?.value ?? x?.text ?? ''}`.replace(/\s+/g, ''),
      ),
    )
  }
  return String(v).replace(/\s+/g, '')
}

function clip(s: string, n = 110): string {
  const one = s.replace(/\s+/g, ' ')
  return one.length > n ? `${one.slice(0, n)}…` : one
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const plan = JSON.parse(readFileSync(args.planPath, 'utf8')) as UnifiedPlan
  const db = openDatabase(args.dbPath)
  try {
    const repo = new QuestionRepository(db)
    const all = repo.findAll()
    const byDetail = new Map<string, (typeof all)[number]>()
    for (const q of all) {
      const key = q.source_detail?.trim()
      if (key) byDetail.set(key, q)
    }

    const items = (plan.questions ?? []).map((w) => w.question ?? w)
    const missing: string[] = []
    type Change = { id: string; detail: string; patch: Record<string, unknown>; changed: string[] }
    const changes: Change[] = []
    let unchanged = 0

    for (const q of items) {
      const detail = (q.source_detail ?? '').trim()
      const cur = byDetail.get(detail)
      if (!cur) {
        missing.push(detail || `（无 source_detail 的第 ${q.no} 题）`)
        continue
      }
      const patch: Record<string, unknown> = {}
      const changed: string[] = []
      for (const f of FIELDS) {
        const next = (q as unknown as Record<string, unknown>)[f]
        if (next === undefined) continue
        if (norm(next) === norm((cur as unknown as Record<string, unknown>)[f])) continue
        patch[f] = next
        changed.push(f)
      }
      if (changed.length === 0) {
        unchanged++
        continue
      }
      changes.push({ id: cur.question_id, detail, patch, changed })
    }

    console.log(`计划 ${items.length} 题｜库中匹配 ${items.length - missing.length}｜有差异 ${changes.length}｜未变 ${unchanged}`)
    if (missing.length) {
      console.log(`\n⚠ 库中找不到 ${missing.length} 题（这些不会写入）：`)
      for (const m of missing.slice(0, 10)) console.log(`  · ${m}`)
    }

    for (const c of changes.slice(0, args.show)) {
      const cur = all.find((x) => x.question_id === c.id)!
      console.log(`\n--- ${c.detail}（${c.changed.join('/')}）`)
      for (const f of c.changed) {
        console.log(`  [${f}] 旧: ${clip(norm((cur as unknown as Record<string, unknown>)[f]))}`)
        console.log(`  [${f}] 新: ${clip(norm(c.patch[f]))}`)
      }
    }
    if (changes.length > args.show) console.log(`\n…另有 ${changes.length - args.show} 题差异未展开（--show N 可看更多）`)

    if (!args.apply) {
      console.log('\n（dry-run，未写库；确认后加 --apply）')
      return
    }

    let ok = 0
    const failed: string[] = []
    for (const c of changes) {
      const res = repo.update(c.id, c.patch as never)
      if (!res) {
        failed.push(`${c.detail}：update 返回 null`)
        continue
      }
      // 写后回读：只有读回来一致才算成功（repo.update 内部会归一化，不能假定透传）
      const after = repo.findById(c.id)
      const bad = FIELDS.filter((f) => c.patch[f] !== undefined && norm((after as unknown as Record<string, unknown> | null)?.[f]) !== norm(c.patch[f]))
      if (bad.length) failed.push(`${c.detail}：回读不一致（${bad.join('/')}）`)
      else ok++
    }
    console.log(`\n已更新 ${ok}/${changes.length} 题` + (failed.length ? `，失败 ${failed.length}` : '，回读全部一致'))
    for (const f of failed.slice(0, 10)) console.log(`  ✗ ${f}`)
  } finally {
    closeDatabase()
  }
}

main()
