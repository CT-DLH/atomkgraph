// 体检结果的修复 CLI（R52）。
//
//   kg-repair plan      [--json] [--include-suspicious]     列出建议（不动库）
//   kg-repair apply     [--dry] [--only merge,rename,reparent] [--from actionable,broken]
//                       [--include-suspicious] [--title <id>=<新标题>] [--suggest-titles]
//   kg-repair do --merge <keep>:<absorb[,absorb]> [--policy keep|longest|union] [--dry]
//   kg-repair do --rename <id>=<标题> [--dry]
//   kg-repair do --reparent <id>=<父id|root> [--dry]
//   kg-repair rollback --batch <id> [--dry]
//
// **不带 --dry 才会真写**；每条都记进 apply_batch，跑错了整个批次一次回滚。
//
// 通用：--db <path>（默认 apps/server/data/atomkgraph.db）

import { join } from 'node:path'
import { openDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { RepairService, type RepairProposal, type RepairPlanItem } from '../../packages/core/src/services/repair-service.js'
import { scanDoctor } from '../../packages/core/src/ingest/kg-doctor.js'
import { loadConfig, chatDetailed } from '../../packages/core/src/llm/client.js'
import { repairJsonText } from '../../packages/core/src/llm/json-repair.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'

const argv = process.argv.slice(2)
function flag(name: string): boolean {
  return argv.includes(`--${name}`)
}
function opt(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}
function optsOf(name: string): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) {
      const v = argv[i + 1]
      if (v && !v.startsWith('--')) out.push(v)
    }
  }
  return out
}
const dbPath = opt('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db')

function usage(msg?: string): never {
  console.log(
    [
      msg ?? '',
      '用法：',
      '  kg-repair plan   [--json] [--include-suspicious]',
      '  kg-repair apply  [--dry] [--only merge,rename,reparent] [--from actionable,nested,near-dup,broken]',
      '                   [--include-suspicious] [--title <id>=<标题>] [--suggest-titles]',
      '  kg-repair do --merge <keep>:<absorb[,absorb]> [--policy keep|longest|union] [--dry]',
      '  kg-repair do --rename <id>=<标题> [--dry]',
      '  kg-repair do --reparent <id>=<父id|root> [--dry]',
      '  kg-repair rollback --batch <id> [--dry]',
      '不带 --dry 才会真写；--title / --suggest-titles 用来给 rename 补标题。',
      '通用：--db <path>（默认 apps/server/data/atomkgraph.db）',
    ]
      .filter(Boolean)
      .join('\n'),
  )
  process.exit(msg ? 1 : 0)
}

/** apply 之后补索引：正文被换掉的节点如果不重新向量化，下次检索会召回旧内容。 */
async function syncIndex(db: DB, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  try {
    const { SearchService } = await import('../../packages/core/src/services/search-service.js')
    const { createEmbedder } = await import('../../packages/core/src/llm/embedding-provider.js')
    const { SettingsService } = await import('../../packages/core/src/services/settings-service.js')
    const settings = new SettingsService(db)
    const s = settings.get().embedding
    const embedder = createEmbedder(s, settings.resolveApiKey(s))
    const svc = new SearchService(db, (text: string, role) => embedder.embed(text, role))
    const n = await svc.indexMany(ids)
    console.log(`索引已同步：${ids.length} 个知识点 / ${n} 块`)
  } catch (e) {
    console.warn(`索引未同步（数据已写好，之后可跑 draft-ingest reindex）：${(e as Error).message}`)
  }
}

function describe(p: RepairPlanItem): string {
  if (p.kind === 'merge') {
    return `merge   保留 ${p.keepId} ← 并入 ${p.absorbIds.join(', ')}  [${p.contentPolicy ?? 'keep'}]`
  }
  if (p.kind === 'rename') {
    return `rename  ${p.id}${p.title ? ` → 「${p.title}」` : ' → 标题待定'}`
  }
  if (p.kind === 'reparent') return `reparent ${p.id} → ${p.toParentId ?? '（根级）'}`
  if (p.kind === 'collapse') {
    return `collapse ${p.containerId} → 子上提为 ${p.childId}  [${p.contentPolicy ?? 'keep'}]`
  }
  return `rewrite ${p.id}（${p.content.length} 字）${p.title ? ` → 「${p.title}」` : ''}`
}

/** rename 类的计划项（含 from/reason）。 */
type RenamePlanItem = Extract<RepairPlanItem, { kind: 'rename' }>

const SUGGEST_SYSTEM = `给重名的知识点起**能区分开的新标题**。

每条输入：现有标题、正文开头、同层其他节点的标题、为什么需要改名。
要求：
- 新标题必须**体现这条正文独有的那个点**（方法名、适用范围、限定条件、章节语境都行），
  让人在同级列表里一眼能分清它和同组的其他几条。
- 12-24 字，名词短语。不要「概述/简介/小结/特点」这种空词，不要带节号，不要用括号凑数。
- 不要给一组里的两条起同一个名字；也不要把两条合并成一条。
- 同层其他节点的标题**不能撞**（名单已给出，那些名字已被占用）。

只输出 JSON：{"items":[{"id":"…","title":"…"}]}，每条输入对应一条输出。`

/**
 * 让模型给「待改名」的条目起标题。
 *
 * 只让它做**起名**这一件事；起得好不好由执行层的校验把关
 * （撞兄弟名 / 空 / 与原名完全相同都会被执行阶段拦下并记进 items.error）。
 */
async function suggestTitles(db: DB, pendings: RenamePlanItem[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (pendings.length === 0) return out
  const cfg = loadConfig('CHAT')
  const chat: ChatFn = chatDetailed
  const payload = pendings.map((p) => {
    const row = db
      .prepare('SELECT title, content FROM knowledge WHERE knowledge_id = ?')
      .get(p.id) as { title: string; content: string } | undefined
    const siblings = db
      .prepare(
        `SELECT title FROM knowledge WHERE deleted_at IS NULL
         AND parent_id = (SELECT parent_id FROM knowledge WHERE knowledge_id = ?)
         AND knowledge_id != ?`,
      )
      .all(p.id, p.id) as Array<{ title: string }>
    return {
      id: p.id,
      title: row?.title ?? '',
      content_excerpt: (row?.content ?? '').slice(0, 260),
      sibling_titles: siblings.map((s) => s.title).slice(0, 12),
      reason: p.reason,
    }
  })

  let text = ''
  try {
    const res = await chat(
      cfg,
      [
        {
          role: 'system' as const,
          content: SUGGEST_SYSTEM,
        },
        { role: 'user' as const, content: JSON.stringify(payload, null, 2) },
      ],
      { json: true, maxTokens: 1200 },
    )
    text = typeof res.content === 'string' ? res.content : ''
    const parsed = JSON.parse(repairJsonText(text)) as {
      items?: Array<{ id?: string; title?: string }>
    }
    for (const it of parsed.items ?? []) {
      if (typeof it.id === 'string' && typeof it.title === 'string' && it.title.trim()) {
        out.set(it.id, it.title.trim())
      }
    }
  } catch (e) {
    // 模型没接上 / 没按格式回，都不能让整条命令崩掉 —— 说清楚「哪几条还没名字」就够了。
    // 留痕很重要：否则会以为「模型认为不用改」，实际是它压根没回答。
    console.warn(
      `模型起名失败（${(e as Error).message}），这 ${pendings.length} 条仍然标题待定，请用 --title 手工指定。`,
    )
    if (text) console.warn(`模型原文（前 200 字）：${text.slice(0, 200)}`)
  }
  return out
}

async function main(): Promise<void> {
  const cmd = argv[0]
  if (!cmd || cmd === 'help' || cmd === '--help') usage()
  // 起名 / 语义修复要调模型和向量，配置来自 `.env`；CLI 是新进程，不主动读一遍
  // 就永远判「未配置」，于是所有带模型的子命令在命令行下都是废的。
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    // 没有 .env 就按现有环境变量跑
  }
  const db = openDatabase(dbPath)
  const svc = new RepairService(db)

  try {
    if (cmd === 'plan') {
      const rep = scanDoctor(db)
      const plan = svc.planFromReport(rep, { includeSuspicious: flag('include-suspicious') })
      if (flag('json')) {
        console.log(JSON.stringify(plan, null, 2))
        return
      }
      if (plan.length === 0) {
        console.log('体检结论里没有需要修复的条目。')
        return
      }
      console.log(`修复建议 ${plan.length} 条（来自 ${rep.counts.nodes} 个知识点）：\n`)
      let last = ''
      for (const p of plan) {
        if (p.from !== last) {
          console.log(`· ${p.from}`)
          last = p.from
        }
        console.log(`  ${describe(p)}`)
        console.log(`    ${p.reason}`)
      }
      const needTitle = plan.filter((p) => p.kind === 'rename' && !p.title).length
      if (needTitle > 0) {
        console.log(
          `\n其中 ${needTitle} 条 rename 还没有新标题：用 --title <id>=<标题> 指定，或 --suggest-titles 让模型起。`,
        )
      }
      console.log('\n执行：kg-repair apply --dry（先看），确认后去掉 --dry')
      return
    }

    if (cmd === 'apply') {
      const dry = flag('dry')
      const rep = scanDoctor(db)
      let plan = svc.planFromReport(rep, { includeSuspicious: flag('include-suspicious') })
      const onlyArg = opt('only')
      if (onlyArg) {
        const kinds = new Set(onlyArg.split(',').map((s) => s.trim()))
        plan = plan.filter((p) => kinds.has(p.kind))
      }
      const fromArg = opt('from')
      if (fromArg) {
        const froms = new Set(fromArg.split(',').map((s) => s.trim()))
        plan = plan.filter((p) => froms.has(p.from))
      }
      // 手写的标题优先于模型提议：人已经想好的不该被模型覆盖
      const manual = new Map<string, string>()
      for (const pair of optsOf('title')) {
        const eq = pair.indexOf('=')
        if (eq <= 0) usage(`--title 格式是 <id>=<标题>`)
        manual.set(pair.slice(0, eq), pair.slice(eq + 1))
      }
      if (flag('suggest-titles')) {
        const pendings = plan.filter((p): p is RenamePlanItem => p.kind === 'rename' && !manual.has(p.id))
        const suggested = await suggestTitles(db, pendings)
        for (const [id, t] of suggested) {
          if (!manual.has(id)) manual.set(id, t)
        }
      }
      if (plan.length === 0) {
        console.log('没有可执行的修复条目。')
        return
      }
      const proposals: RepairProposal[] = plan.map((p) => {
        if (p.kind === 'rename') {
          const t = manual.get(p.id) ?? p.title ?? null
          return { kind: 'rename', id: p.id, title: t }
        }
        if (p.kind === 'merge') {
          return {
            kind: 'merge',
            keepId: p.keepId,
            absorbIds: p.absorbIds,
            contentPolicy: p.contentPolicy,
            replacementContent: p.replacementContent,
          }
        }
        if (p.kind === 'collapse') {
          return {
            kind: 'collapse',
            containerId: p.containerId,
            childId: p.childId,
            contentPolicy: p.contentPolicy,
          }
        }
        if (p.kind === 'reparent') return { kind: 'reparent', id: p.id, toParentId: p.toParentId }
        return {
          kind: 'rewrite',
          id: p.id,
          content: p.content,
          title: p.title,
          expectContentHash: p.expectContentHash,
        }
      })

      const r = svc.run(proposals, { dryRun: dry, note: 'kg-repair apply' })
      console.log(`${dry ? '[dry-run] ' : ''}批次 ${r.batch.batch_id}`)
      for (let i = 0; i < r.items.length; i++) {
        const it = r.items[i]!
        if (it.ok) console.log(`  ✓ ${describe(plan[i] as RepairPlanItem)}`)
        else console.log(`  ✗ ${describe(plan[i] as RepairPlanItem)}\n      ${it.error}`)
      }
      console.log(`统计：${JSON.stringify(r.stats)}`)
      if (dry) {
        console.log('\ndry-run 未产生任何写入。确认后去掉 --dry 再跑一次。')
        return
      }
      await syncIndex(db, r.reindex)
      console.log(`回滚：kg-repair rollback --batch ${r.batch.batch_id}`)
      return
    }

    if (cmd === 'do') {
      const dry = flag('dry')
      let proposals: RepairProposal[]
      const mergeArg = opt('merge')
      const renameArg = opt('rename')
      const reparentArg = opt('reparent')
      if (mergeArg) {
        const [keep, rest] = mergeArg.split(':')
        const policy = (opt('policy') ?? 'keep') as 'keep' | 'longest' | 'union'
        if (!keep || !rest) usage('--merge 格式是 <keep>:<absorb[,absorb]>')
        proposals = [
          { kind: 'merge', keepId: keep, absorbIds: rest.split(',').filter(Boolean), contentPolicy: policy },
        ]
      } else if (renameArg) {
        const eq = renameArg.indexOf('=')
        if (eq <= 0) usage('--rename 格式是 <id>=<标题>')
        proposals = [{ kind: 'rename', id: renameArg.slice(0, eq), title: renameArg.slice(eq + 1) }]
      } else if (reparentArg) {
        const eq = reparentArg.indexOf('=')
        if (eq <= 0) usage('--reparent 格式是 <id>=<父id|root>')
        const to = reparentArg.slice(eq + 1)
        proposals = [
          { kind: 'reparent', id: reparentArg.slice(0, eq), toParentId: to === 'root' ? null : to },
        ]
      } else {
        usage('do 需要 --merge / --rename / --reparent 之一')
      }
      const r = svc.run(proposals, { dryRun: dry, note: 'kg-repair do' })
      for (const it of r.items) {
        console.log(it.ok ? `✓ ${JSON.stringify(it.detail ?? {})}` : `✗ ${it.error}`)
      }
      if (!dry) {
        await syncIndex(db, r.reindex)
        console.log(`批次 ${r.batch.batch_id}（回滚：kg-repair rollback --batch ${r.batch.batch_id}）`)
      } else {
        console.log('dry-run 未写入。')
      }
      return
    }

    if (cmd === 'rollback') {
      const batchId = opt('batch')
      if (!batchId) usage('rollback 需要 --batch <id>')
      const dry = flag('dry')
      const r = svc.rollback(batchId, { dryRun: dry })
      if (!r.batch) {
        console.log(`批次 ${batchId} 不存在`)
        return
      }
      console.log(`${dry ? '[dry-run] ' : ''}批次 ${batchId}`)
      console.log(`  恢复节点 ${r.restored.length} 个${r.restored.length ? `：${r.restored.join(', ')}` : ''}`)
      console.log(`  回改字段 ${r.reverted} 处 · 边搬回 ${r.linksBack} 条`)
      for (const s of r.skipped) console.log(`  ⚠ 未能还原 ${s.target}：${s.why}`)
      return
    }

    usage(`未知命令：${cmd}`)
  } finally {
    db.close()
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
