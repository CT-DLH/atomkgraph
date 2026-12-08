// 存量优化流水线 CLI（图谱内部结构治理，与增量录入无关）。
//
//   kg-optimize scan    [--scope <s,...>] [--depth N] [--json]
//   kg-optimize propose [--scope <s,...>] [--out <plan.json>]
//   kg-optimize dedup   [--scope <s,...>] [--out <plan.json>] [--only-title] [--max-groups N] [--no-cache]
//   kg-optimize refine  --scope <s,...> [--level N] [--out <plan.json>] [--no-cache]
//   kg-optimize review  [--plan <plan.json>] [--out <md>]
//   kg-optimize apply   --tier <auto|review|manual> --confirm <planHash> [--plan <f>] [--dry-run]
//   kg-optimize verify  [--batch <id>] [--scope <s,...>]
//   kg-optimize rollback --batch <id> [--dry-run]
//
// `--scope` 限定**子树**（id 或标题，逗号分隔；也可重复给多次）。
// 范围外的节点只参与比对，不允许被改动。
//
// 通用：--db <path>（默认 apps/server/data/atomkgraph.db）

import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { openDatabase, closeDatabase } from '../../packages/core/src/db/connection.js'
import {
  analyzeGraph,
  proposeOptimizations,
  resolveScope,
  graphFingerprint,
  MERGE_SIMILARITY,
  DEEP_CHAIN_MIN,
  OPTIMIZER_VERSION,
  type OptimizePlan,
  type OptimizeTier,
  type OptimizeProposal,
  type ScopeResolution,
} from '../../packages/core/src/ingest/kg-optimizer.js'
import { RepairService } from '../../packages/core/src/services/repair-service.js'
import { proposeByLlm, LLM_OPTIMIZER_VERSION } from '../../packages/core/src/ingest/kg-llm-optimize.js'
import { refineLevel } from '../../packages/core/src/ingest/kg-llm-refine.js'

const argv = process.argv.slice(2)
const flag = (n: string): boolean => argv.includes(`--${n}`)
const opt = (n: string): string | undefined => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : undefined
}
/** 可重复、可逗号分隔的参数 */
const multi = (n: string): string[] => {
  const out: string[] = []
  argv.forEach((a, i) => {
    if (a === `--${n}` && argv[i + 1]) out.push(...argv[i + 1]!.split(','))
  })
  return out.map((s) => s.trim()).filter(Boolean)
}

const dbPath = opt('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db')
const mode = argv[0] ?? 'scan'
const planPath = opt('plan') ?? 'scripts/output/optimize-plan.json'

// `dedup` / `refine` 要调模型，而模型配置来自 `.env`。CLI 每次都是新进程，
// 不主动读一遍就永远判「未配置」——这两个模式等于永远跑不起来
// （实测：直接跑 dedup 报「需要可用的对话模型」）。scan/propose/apply 不受影响。
try {
  process.loadEnvFile(join(process.cwd(), '.env'))
} catch {
  // 没有 .env 就按现有环境变量跑（CI / 容器里用真环境变量）
}

const db = openDatabase(dbPath)
// 显式标注类型（不是靠推断），否则 TS 的控制流分析不认「调用后不可达」，
// 下面的 `if (!x) close(1)` 之后仍然认为 x 可能为 undefined
const close: (code?: number) => never = (code = 0) => {
  closeDatabase()
  process.exit(code)
}

const scopeSpecs = multi('scope')
const depthRaw = opt('depth')
const depth = depthRaw !== undefined ? Number(depthRaw) : undefined

let scope: ScopeResolution | undefined
if (scopeSpecs.length > 0) {
  if (depth !== undefined && (!Number.isFinite(depth) || depth < 1)) {
    console.error('--depth 必须是 ≥1 的整数')
    close(1)
  }
  scope = resolveScope(db, scopeSpecs, depth)
  if (scope.ambiguous.length > 0) {
    console.error('✗ 标题命中多个节点，请改用 knowledge_id 指定：')
    for (const a of scope.ambiguous) {
      console.error(`  「${a.spec}」:`)
      for (const c of a.candidates) console.error(`    ${c.id}  ${c.title}`)
    }
    close(1)
  }
  if (scope.missing.length > 0) {
    console.error(`✗ 找不到：${scope.missing.join('、')}`)
    close(1)
  }
  if (scope.roots.length === 0) {
    console.error('✗ 范围为空')
    close(1)
  }
}

const scopeLabel = scope
  ? `范围：${scope.roots.map((r) => r.title).join(' + ')}${scope.depth ? `（${scope.depth} 层）` : ''}`
  : '范围：全量'

const tl: OptimizeTier[] = ['auto', 'review', 'manual', 'observe']

// ─────────────────────────── scan ───────────────────────────
if (mode === 'scan' || mode === 'report') {
  const report = analyzeGraph(db, { scope })
  if (flag('json')) {
    console.log(JSON.stringify({ version: OPTIMIZER_VERSION, ...report }, null, 2))
    close(0)
  }
  const lines: string[] = []
  const say = (s = ''): void => {
    lines.push(s)
    console.log(s)
  }

  // 可合并 / 应改名 不能拿 d.action 直接报：那个字段只看正文相似度，
  // 会把「含 √(x²+a²) 的积分」三个不同公式族（共用 mergeKey）报成「应改名」。
  // 以提案为准 —— 提案层判过假重名、跨父同名、双挂载。
  const scanPlan = proposeOptimizations(db, { scope, withIndex: false })
  const mergeTargets = new Set(
    scanPlan.proposals.filter((p) => p.kind === 'merge').flatMap((p) => p.targetIds),
  )
  const blocking = scanPlan.proposals.filter((p) => p.blocked).length
  say(`存量优化体检 v${OPTIMIZER_VERSION}（${scopeLabel}；${report.scopedNodes}/${report.nodes} 个节点，只读）`)
  say('')
  say('══ 概览 ══')
  say(
    `  待办提案      ${scanPlan.proposals.length} 条：auto ${scanPlan.stats.auto} / review ${scanPlan.stats.review}` +
      ` / manual ${scanPlan.stats.manual} / 只报告 ${scanPlan.stats.observe}`,
  )
  say(
    `  重名分组      ${report.stats.duplicateGroups} 组（真重复待合并 ${mergeTargets.size} 个节点，` +
      `其余是假重名或跨父同名，只报告${blocking > 0 ? `；${blocking} 条被阻塞` : ''}）`,
  )
  say(`  扁平化候选    ${report.stats.flattenCandidates} 个（单子节点容器，只提父子名字冗余的）`)
  say(`  过深链        ${report.stats.deepChains} 条（连续 ≥${DEEP_CHAIN_MIN} 层单子节点）`)
  // doctor 是 kg-doctor 的全库体检，不随 --scope 变（断链/近似重复的判定要跨子树才有意义）
  const globalTag = scope ? '（全库）' : ''
  say(`  近似重复      ${report.doctor.nearDuplicates.length} 对${globalTag}`)
  say(`  断链/环       ${report.doctor.broken.length} 个${globalTag}`)
  say('')

  say('══ 重名分组（Top 20）══')
  for (const d of report.duplicates.slice(0, 20)) {
    const mark = mergeTargets.has(d.nodes[0]!.knowledge_id) ? '合并' : '报告'
    const where =
      d.inScopeCount === d.nodes.length ? '全在范围内' : `范围内 ${d.inScopeCount}/${d.nodes.length}`
    say(`  [${mark} 相似${(d.similarity * 100).toFixed(0)}% ${where}] ${d.key}`)
    d.nodes.forEach((n, i) => {
      const p = d.parentTitles[i] ?? '<根>'
      say(`      · ${n.title} (${n.content.trim().length}字) ← ${p}`)
    })
  }
  if (report.duplicates.length > 20) say(`  …还有 ${report.duplicates.length - 20} 组`)
  say('')

  say('══ 扁平化候选（Top 20，有内容的优先）══')
  for (const f of report.flatten.slice(0, 20)) {
    say(`  [${f.containerHasContent ? '需上提内容' : '可直接提升'}] ${f.container.title} → ${f.child.title}`)
  }
  if (report.flatten.length > 20) say(`  …还有 ${report.flatten.length - 20} 个`)
  say('')

  say('══ 过深链（Top 10）══')
  for (const c of report.deepChains.slice(0, 10)) {
    say(`  深度 ${c.depth}: ${c.titles.join(' → ')}`)
  }
  if (report.deepChains.length > 10) say(`  …还有 ${report.deepChains.length - 10} 条`)
  say('')
  say('下一步：kg-optimize propose 生成分档提案，review 审阅，apply 执行。')

  if (mode === 'report') {
    const out = opt('out') ?? 'scripts/output/optimize-report.md'
    writeFileSync(out, `# 存量优化体检报告\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`, 'utf8')
    console.log(`\n报告已写入：${out}`)
  }
  close(0)
}

// ───────────────────────── propose ─────────────────────────
if (mode === 'propose') {
  const plan = proposeOptimizations(db, { scope, withIndex: !flag('no-index') })
  const out = opt('out') ?? planPath
  writeFileSync(out, JSON.stringify(plan, null, 2), 'utf8')

  console.log(`提案已生成：${out}`)
  console.log(`${scopeLabel}；指纹 ${plan.graphFingerprint} / planHash ${plan.planHash}`)
  console.log(
    `共 ${plan.proposals.length} 条：auto ${plan.stats.auto} / review ${plan.stats.review} / manual ${plan.stats.manual} / observe ${plan.stats.observe}`,
  )
  for (const p of plan.proposals.filter((x) => x.tier === 'auto')) {
    console.log(`  [auto] ${p.kind}  ${p.reason}`)
  }
  if (plan.stats.auto === 0) console.log('  （没有 auto 档，所有动作都需人工确认）')
  console.log(`\n下一步：kg-optimize review --plan ${out}`)
  close(0)
}

// ─────────────────────── dedup（LLM 判重） ───────────────────────
// 与 propose 的区别：propose 用归一键 + 字符相似度筛候选再分档，判的是字符串；
// dedup 把整棵树的标题清单交给模型找重复，再逐组读正文裁决。执行层完全复用。
if (mode === 'dedup') {
  const maxGroupsRaw = opt('max-groups')
  const maxGroups = maxGroupsRaw !== undefined ? Number(maxGroupsRaw) : undefined
  if (maxGroups !== undefined && (!Number.isFinite(maxGroups) || maxGroups < 1)) {
    console.error('--max-groups 必须是 ≥1 的整数')
    close(1)
  }
  const out = opt('out') ?? planPath
  const modelsRaw = opt('models')
  try {
    const r = await proposeByLlm(db, {
      scope,
      cache: !flag('no-cache'),
      onlyTitle: flag('only-title'),
      maxGroups,
      models: modelsRaw ? modelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      onProgress: (m) => console.log(m),
    })
    writeFileSync(out, JSON.stringify(r.plan, null, 2), 'utf8')

    console.log('')
    console.log(`提案已生成：${out}`)
    console.log(
      `范围：${scopeLabel}；标题清单 ${r.stats.nodes} 个节点 / ${r.plan.inventory.chars} 字符（${r.stats.batches} 批，范围内 ${r.plan.inventory.scoped} 个）`,
    )
    console.log(
      `模型 ${r.plan.model}　引擎 LLM v${LLM_OPTIMIZER_VERSION}　指纹 ${r.plan.graphFingerprint} / planHash ${r.plan.planHash}`,
    )
    console.log(
      `标题判重 ${r.stats.titleGroups} 组 → 正文裁决 ${r.stats.verified} 组` +
        (r.stats.cached > 0 ? `（缓存命中 ${r.stats.cached} 次）` : ''),
    )
    console.log(
      `共 ${r.plan.proposals.length} 条：auto ${r.plan.stats.auto} / review ${r.plan.stats.review}` +
        ` / manual ${r.plan.stats.manual} / observe ${r.plan.stats.observe}`,
    )
    for (const p of r.plan.proposals) {
      console.log(`  [${p.tier}] ${p.kind}  ${p.reason}`)
    }
    if (r.plan.dropped.length > 0) {
      console.log(`\n丢弃 ${r.plan.dropped.length} 组（模型报了但不合规）：`)
      for (const d of r.plan.dropped) console.log(`  - ${d}`)
    }
    if (r.warnings.length > 0) {
      console.log('\n警告：')
      for (const w of r.warnings) console.log(`  - ${w}`)
    }
    console.log(`\n下一步：kg-optimize review --plan ${out}`)
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`)
    close(1)
  }
  close(0)
}

// ────────────────────── refine（LLM 逐层结构） ──────────────────────
// 一层一个 plan：塌缩会改父子关系，第 N 层执行完，第 N+1 层的「父容器是谁」才确定。
if (mode === 'refine') {
  if (!scope) {
    console.error('refine 需要 --scope <id或标题>（逐层整理必须限定一棵子树）')
    close(1)
  }
  const level = Number(opt('level') ?? '1')
  if (!Number.isFinite(level) || level < 1) {
    console.error('--level 必须是 ≥1 的整数（1 = 范围根本身）')
    close(1)
  }
  const out = opt('out') ?? planPath
  const modelsRaw = opt('models')
  try {
    const r = await refineLevel(db, {
      scope,
      level,
      cache: !flag('no-cache'),
      models: modelsRaw ? modelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      onProgress: (m) => console.log(m),
    })
    writeFileSync(out, JSON.stringify(r.plan, null, 2), 'utf8')

    console.log('')
    console.log(`提案已生成：${out}`)
    console.log(
      `第 ${r.stats.level} 层：${r.stats.containers} 个容器 → ${r.stats.decisions} 条判断 / ${r.plan.proposals.length} 条提案` +
        (r.stats.cached > 0 ? '（缓存命中）' : ''),
    )
    console.log(
      `模型 ${r.plan.model}　指纹 ${r.plan.graphFingerprint} / planHash ${r.plan.planHash}`,
    )
    console.log(
      `分档：auto ${r.plan.stats.auto} / review ${r.plan.stats.review} / manual ${r.plan.stats.manual} / observe ${r.plan.stats.observe}`,
    )
    for (const p of r.plan.proposals) {
      console.log(`  [${p.tier}] ${p.kind}  ${p.reason}`)
      if (p.blocked) console.log(`      ⚠ 阻塞：${p.blocked}`)
    }
    if (r.plan.dropped.length > 0) {
      console.log(`\n丢弃 ${r.plan.dropped.length} 条判断：`)
      for (const d of r.plan.dropped) console.log(`  - ${d}`)
    }
    if (r.warnings.length > 0) {
      console.log('\n警告：')
      for (const w of r.warnings) console.log(`  - ${w}`)
    }
    console.log(
      `\n下一步：review → apply；**执行完这一层再跑下一层**：\n` +
        `  kg-optimize refine --scope ${scopeSpecs.join(',')} --level ${r.stats.level + 1}`,
    )
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`)
    close(1)
  }
  close(0)
}

// ───────────────────────── review ──────────────────────────
if (mode === 'review') {
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as OptimizePlan & {
    engine?: string
    llmVersion?: number
    model?: string
    dropped?: string[]
  }
  const lines: string[] = []
  const say = (s = ''): void => {
    lines.push(s)
    console.log(s)
  }
  const scopeText = plan.scope
    ? plan.scope.roots.map((r) => r.title).join(' + ') + (plan.scope.depth ? `（${plan.scope.depth} 层）` : '')
    : '全量'

  say(`# 存量优化提案审阅稿`)
  say('')
  say(`- 范围：${scopeText}（${plan.scopedNodes}/${plan.nodes} 个节点）`)
  say(`- 生成：${plan.createdAt}　版本 v${plan.version}`)
  if (plan.engine === 'llm') {
    say(`- 引擎：**LLM 判重** v${plan.llmVersion}（${plan.model}）——判据是正文内容，不是字符相似度`)
  }
  say(`- 指纹：\`${plan.graphFingerprint}\`　planHash：\`${plan.planHash}\``)
  say(`- 分档：auto ${plan.stats.auto} / review ${plan.stats.review} / manual ${plan.stats.manual} / observe ${plan.stats.observe}`)
  say('')

  const tierTitle: Record<OptimizeTier, string> = {
    auto: 'auto —— 可直接执行（判据硬、无信息损失）',
    review: 'review —— 需人确认（内容有差异 / 要选主位置）',
    manual: 'manual —— 缺动作或需逐条判断，本版不自动执行',
    observe: 'observe —— 只报告，不改动',
  }

  for (const tier of tl) {
    const list = plan.proposals.filter((p) => p.tier === tier)
    if (list.length === 0) continue
    say(`## ${tierTitle[tier]}（${list.length}）`)
    say('')
    for (const p of list) {
      say(`### \`${p.id}\` [${p.kind}] ${p.reason}`)
      say('')
      const shown = p.targetIds.slice(0, 8)
      say(
        `- 涉及节点：${shown.map((id) => `\`${id}\``).join('、')}` +
          (p.targetIds.length > shown.length ? ` …等 ${p.targetIds.length} 个` : ''),
      )
      const ev = p.evidence
      if (ev.parents) say(`- 父路径：${(ev.parents as string[]).join(' / ')}`)
      if (ev.chars) say(`- 字数：${(ev.chars as number[]).join(' / ')}`)
      if (ev.similarity !== undefined) say(`- 相似度：${ev.similarity}`)
      if (ev.relation !== undefined) {
        say(
          `- 模型判定：**${ev.relation}**（置信 ${ev.confidence ?? '?'}）` +
            (ev.identicalHash === true ? '；正文字节完全相同' : ''),
        )
      }
      if (ev.llmReason) say(`- 模型理由：${ev.llmReason}`)
      if (p.repair?.kind === 'merge') {
        say(
          `- 动作：merge → 保留 \`${p.repair.keepId}\`，吸收 ${p.repair.absorbIds.map((i) => `\`${i}\``).join('、')}，正文策略 \`${p.repair.contentPolicy ?? 'keep'}\``,
        )
        if (p.repair.contentPolicy === 'rewrite') {
          const draft = p.repair.replacementContent ?? ''
          say(`- 改写稿：${draft.length} 字（执行后**整体替换** keeper 正文）`)
          say('')
          say('```markdown')
          say(draft.length > 4000 ? `${draft.slice(0, 4000)}\n…（截断，完整稿见 plan.json）` : draft)
          say('```')
        }
      }
      if (p.repair?.kind === 'rewrite') {
        say(`- 动作：rewrite \`${p.repair.id}\`（${p.repair.content.length} 字）${p.repair.title ? `，标题改为「${p.repair.title}」` : ''}`)
        say('')
        say('```markdown')
        say(
          p.repair.content.length > 4000
            ? `${p.repair.content.slice(0, 4000)}\n…（截断，完整稿见 plan.json）`
            : p.repair.content,
        )
        say('```')
      }
      if (p.repair?.kind === 'rename') {
        say(`- 动作：rename \`${p.repair.id}\` → 「${p.repair.title ?? '待定'}」`)
      }
      if (p.reindexIds) say(`- 待重建索引：${p.reindexIds.length} 个（跑 \`tsx scripts/reindex-stale.ts\`）`)
      if (p.blocked) say(`- ⚠ 阻塞：${p.blocked}`)
      for (const w of p.warnings) say(`- ⚠ ${w}`)
      say('')
    }
  }

  if (plan.dropped && plan.dropped.length > 0) {
    say(`## 丢弃的重复组（${plan.dropped.length}）`)
    say('')
    say('模型报了这些组，但校验没通过。列出来是为了让人确认判据没误杀：')
    say('')
    for (const d of plan.dropped) say(`- ${d}`)
    say('')
  }

  const out = opt('out')
  if (out) {
    writeFileSync(out, lines.join('\n'), 'utf8')
    console.log(`\n审阅稿已写入：${out}`)
  }
  // 分档不同的下一步不一样：auto 档常常只有「重建索引」，那不是 apply 能干的活
  const byTier = (t: OptimizeTier): OptimizeProposal[] => plan.proposals.filter((p) => p.tier === t)
  const autoRepair = byTier('auto').filter((p) => p.repair).length
  const autoReindex = byTier('auto').flatMap((p) => p.reindexIds ?? []).length
  const tips: string[] = []
  if (autoReindex > 0) tips.push(`索引：tsx scripts/reindex-stale.ts（${autoReindex} 个节点）`)
  if (autoRepair > 0) tips.push(`自动修复：kg-optimize apply --tier auto --confirm ${plan.planHash}`)
  if (byTier('review').some((p) => p.repair)) {
    tips.push(`需人确认的修复：kg-optimize apply --tier review --confirm ${plan.planHash}`)
  }
  if (tips.length === 0) tips.push('本批没有可执行的修复动作')
  console.log(`\n下一步：\n  ${tips.join('\n  ')}`)
  close(0)
}

// ────────────────────────── apply ──────────────────────────
if (mode === 'apply') {
  const tier = (opt('tier') ?? '') as OptimizeTier
  if (!tl.includes(tier) || tier === 'observe') {
    console.error('--tier 必须是 auto / review / manual 之一（observe 档只报告，不能执行）')
    close(1)
  }
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as OptimizePlan
  const dryRun = flag('dry-run')

  // 库在提案生成后被改过 → 提案可能指向已不存在的节点，直接拒绝
  const now = graphFingerprint(db)
  if (!dryRun && now !== plan.graphFingerprint) {
    console.error(`✗ 库已变化（提案 ${plan.graphFingerprint} → 当前 ${now}），请重新 propose`)
    close(1)
  }

  const confirm = opt('confirm')
  if (!dryRun && confirm !== plan.planHash) {
    console.error(`✗ 需要 --confirm ${plan.planHash}（确认执行的就是审阅过的这批）`)
    close(1)
  }

  const chosen = plan.proposals.filter((p) => p.tier === tier)
  const reps = chosen.filter((p) => p.repair).map((p) => p.repair!)
  const reindexIds = chosen.flatMap((p) => p.reindexIds ?? [])

  if (reps.length === 0) {
    console.log(`tier=${tier} 没有可自动执行的修复动作（${chosen.length} 条提案在这个档里）`)
    if (reindexIds.length > 0) {
      console.log(`其中 ${reindexIds.length} 个节点需要重建索引：tsx scripts/reindex-stale.ts`)
    }
    close(0)
  }

  console.log(`tier=${tier}：执行 ${reps.length} 个修复动作${dryRun ? '（dry-run，不写库）' : ''}`)
  const svc = new RepairService(db)
  const planScope = plan.scope ? plan.scope.roots.map((r) => r.title).join('+') : 'all'
  const result = svc.run(reps, {
    dryRun,
    note: `kg-optimize tier=${tier} scope=${planScope}`,
  })

  for (const item of result.items) {
    const tag = item.ok ? '✓' : '✗'
    const k = item.proposal.kind
    const brief =
      k === 'merge'
        ? `merge ${item.proposal.keepId} ← ${item.proposal.absorbIds.join(',')}` +
          (item.proposal.contentPolicy === 'rewrite' ? '（正文改写稿整体替换）' : '')
        : k === 'rename'
          ? `rename ${item.proposal.id} → ${item.proposal.title}`
        : k === 'reparent'
          ? `reparent ${item.proposal.id}`
        : k === 'collapse'
          ? `collapse ${item.proposal.containerId} → ${item.proposal.childId}`
          : `rewrite ${item.proposal.id}（${item.proposal.content.length} 字）`
    console.log(`  ${tag} ${brief}${item.error ? `：${item.error}` : ''}`)
  }
  console.log(
    `\n批次 ${result.batch.batch_id}　合并 ${result.stats.merge ?? 0} / 改名 ${result.stats.rename ?? 0} / 搬移 ${result.stats.reparent ?? 0} / 塌缩 ${result.stats.collapse ?? 0} / 改写 ${result.stats.rewrite ?? 0} / 失败 ${result.stats.failed ?? 0}`,
  )
  if (dryRun) {
    console.log('（dry-run 只预演：不写节点、不记账，可直接重跑）')
  } else if (result.reindex.length > 0) {
    console.log(`需重建索引：${result.reindex.length} 个 → tsx scripts/reindex-stale.ts`)
  }
  if (reindexIds.length > 0) {
    console.log(`另有 ${reindexIds.length} 个节点索引漂移：tsx scripts/reindex-stale.ts`)
  }
  if (!dryRun) console.log(`回滚：kg-optimize rollback --batch ${result.batch.batch_id}`)
  close(0)
}

// ───────────────────────── verify ──────────────────────────
if (mode === 'verify') {
  const batchId = opt('batch')
  const report = analyzeGraph(db, { scope })

  if (batchId) {
    const batch = db
      .prepare('SELECT batch_id, source, note, stats_json, create_time FROM apply_batch WHERE batch_id = ?')
      .get(batchId) as
      | { batch_id: string; source: string; note: string; stats_json: string; create_time: string }
      | undefined
    if (!batch) {
      console.error(`✗ 批次 ${batchId} 不存在`)
      close(1)
    }
    const items = db
      .prepare('SELECT action, COUNT(*) AS c FROM apply_batch_item WHERE batch_id = ? GROUP BY action')
      .all(batchId) as Array<{ action: string; c: number }>
    console.log(`批次 ${batch.batch_id}（${batch.source}）${batch.create_time}`)
    console.log(`  note: ${batch.note}`)
    console.log(`  stats: ${batch.stats_json}`)
    console.log(`  记账条目：${items.map((i) => `${i.action}=${i.c}`).join(' / ') || '（无）'}`)
  }

  // 待办以**提案**为准，不要拿原始重名分组重算：
  // 归一键会把「含 √(x²+a²) 的积分」三个不同公式族并成一组，
  // 拿分组算就会报「3 组需人工改名」，而提案层早就判成假重名、什么都不用做。
  const plan = proposeOptimizations(db, { scope, withIndex: false })
  const todo = plan.stats.auto + plan.stats.review + plan.stats.manual
  console.log(`\n当前状态（${scopeLabel}）：`)
  console.log(
    `  待办 ${plan.proposals.length} 条：auto ${plan.stats.auto} / review ${plan.stats.review}` +
      ` / manual ${plan.stats.manual} / 只报告 ${plan.stats.observe}`,
  )
  console.log(`  重名分组 ${report.duplicates.length} 组（假重名与跨父同名只在报告里）`)
  console.log(`  扁平化候选 ${report.flatten.length} 个（只提名字冗余的）`)
  console.log(`  过深链 ${report.deepChains.length} 条（≥${DEEP_CHAIN_MIN} 层才算）`)
  console.log(`  断链/环 ${report.doctor.broken.length} 个`)
  console.log(
    plan.stats.auto + plan.stats.review === 0
      ? todo === 0
        ? '\n✓ 没有待执行的结构修复'
        : `\n✓ 没有可自动执行的（剩 ${plan.stats.manual} 条需要人工判断）`
      : '\n⚠ 还有可执行的提案，先 review 再 apply',
  )
  close(0)
}

// ──────────────────────── rollback ─────────────────────────
if (mode === 'rollback') {
  const batchId = opt('batch')
  if (!batchId) {
    console.error('rollback 需要 --batch <id>')
    close(1)
  }
  const svc = new RepairService(db)
  const r = svc.rollback(batchId, { dryRun: flag('dry-run') })
  if (!r.batch) {
    console.error(`✗ 批次 ${batchId} 不存在`)
    close(1)
  }
  console.log(`回滚 ${r.batch.batch_id}${flag('dry-run') ? '（dry-run）' : ''}`)
  console.log(`  取消软删 ${r.restored.length} 个`)
  console.log(`  回改字段 ${r.reverted} 处`)
  console.log(`  迁回边 ${r.linksBack} 条`)
  if (r.skipped.length > 0) {
    console.log(`  ⚠ 未能还原 ${r.skipped.length} 处：`)
    for (const s of r.skipped.slice(0, 20)) console.log(`    · ${s.target}：${s.why}`)
  }
  if (r.reverted > 0 || r.restored.length > 0) {
    console.log('  正文/标题已回改，向量索引可能过期：tsx scripts/reindex-stale.ts')
  }
  close(0)
}

console.error(`未知命令：${mode}\n可用：scan | propose | review | apply | verify | rollback`)
close(1)
