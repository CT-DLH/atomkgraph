// 题目流水线普查（R41）：把一整个目录的 PDF 跑一遍，每份文件落一条 JSONL。
//
// 为什么要单独写一个驱动：`question-ingest.ts` 是「一份文件一条命令」，跑 70 份要盯 70 次，
// 而且中途崩了不知道跑到哪。普查驱动负责：
//   · 目录遍历 + 断点续跑（已落过条目的文件直接跳过，崩了重跑不浪费已做的 OCR）
//   · 每个文件独立 try/catch：一份 PDF 炸了不能带走后面 69 份
//   · 把抽出来的题存盘，后面的查重/挂载分析可以直接吃这份快照，不用再花一遍 OCR
//
// 三个阶段从便宜到贵：
//   probe   —— 只看文本层 + 选路，不调 LLM。几十份文件几十秒，用来摸语料形状
//   extract —— 加上真解析 + 分块 + 抽题。这一步最贵（OCR + 逐块调模型）
//   full    —— 再加上查重判定 + 挂知识点 + 落库（落 --db 指定的库）
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/sweep-ingest.ts \
//     --dir "D:/work/learning/数学竞赛/真题" --phase probe --out .cache/e2e/sweep/probe.jsonl
//
// 默认 **不写库**。`--apply` 才落库（配合 --db 指向临时副本，别拿生产库做普查）。

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  appendFileSync,
  writeFileSync,
  statSync,
} from 'node:fs'
import { join, relative, extname, dirname, basename } from 'node:path'

import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { parseFile, ParseError } from '../../packages/core/src/ingest/parse.js'
import {
  recommendRoute,
  shouldEscalateOnEmpty,
  shouldEscalateToVision,
  type LayerDiag,
  type RouteDecision,
} from '../../packages/core/src/ingest/text-layer-quality.js'
import { segmentDocument, type Segment, type SegmentMode } from '../../packages/core/src/ingest/segment.js'
import {
  extractQuestions,
  type ExtractedQuestion,
  type ExtractResult,
} from '../../packages/core/src/ingest/extract.js'
import { LLMError } from '../../packages/core/src/llm/client.js'
import { applyQuestions } from '../../packages/core/src/ingest/apply.js'
import { dedupeQuestions } from '../../packages/core/src/ingest/dedupe.js'
import { applyLinks, linkQuestions } from '../../packages/core/src/ingest/link.js'
import { embedText, loadEmbeddingConfig } from '../../packages/core/src/llm/embedding.js'

type Phase = 'probe' | 'extract' | 'full'

interface Args {
  /** 与 list 二者必有其一：dir 递归遍历，list 是精确清单 */
  dir?: string
  phase: Phase
  out: string
  dbPath: string
  mode: SegmentMode
  apply: boolean
  dpi?: number
  limitFiles?: number
  only?: string
  /** 文件路径清单（每行一个）。--only 是子串匹配，区分不了「试题」和「答案解析」，用例清单更准 */
  list?: string
  /** 跳过挂载（挂载要把整棵树喂进每一次调用，最费 token） */
  noLink: boolean
  /** 跳过查重判定 */
  noDedup: boolean
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const dir = get('dir')
  const list = get('list')
  if (!dir && !list) {
    console.error(
      '用法：--dir <目录> [--phase probe|extract|full] [--out <jsonl>] [--db 路径] ' +
        '[--mode paper|material] [--dpi 200] [--limit-files N] [--only 文件名片段] [--list 清单文件] ' +
        '[--no-link] [--no-dedup] [--apply]',
    )
    process.exit(2)
  }
  const phase = (get('phase') ?? 'extract') as Phase
  if (phase !== 'probe' && phase !== 'extract' && phase !== 'full') {
    console.error(`--phase 只能是 probe / extract / full，收到 ${phase}`)
    process.exit(2)
  }
  return {
    ...(dir ? { dir } : {}),
    ...(list ? { list } : {}),
    phase,
    out: get('out') ?? `.cache/e2e/sweep/${phase}.jsonl`,
    dbPath: get('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db'),
    mode: get('mode') === 'material' ? 'material' : 'paper',
    apply: argv.includes('--apply'),
    ...(get('dpi') ? { dpi: Number(get('dpi')) } : {}),
    ...(get('limit-files') ? { limitFiles: Number(get('limit-files')) } : {}),
    ...(get('only') ? { only: get('only') } : {}),
    ...(get('list') ? { list: get('list') } : {}),
    noLink: argv.includes('--no-link'),
    noDedup: argv.includes('--no-dedup'),
  }
}

/** 递归找 PDF，按路径排序（同届的卷子挨着跑，缓存命中更稳）。 */
function findPdfs(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (extname(name).toLowerCase() === '.pdf') out.push(p)
    }
  }
  walk(dir)
  return out
}

/**
 * 已跑过且**成功**的文件（断点续跑：崩了重跑不重做 OCR / 不重花 token）。
 *
 * 失败的不算完成。上游断几分钟是常态，那段时间里跑的文件全是 `fetch failed`；
 * 要是把失败的也记成已完成，「70 份跑完」就是假的——重跑时它们会被静默跳过。
 */
function loadDone(outPath: string): Set<string> {
  const done = new Set<string>()
  if (!existsSync(outPath)) return done
  for (const line of readFileSync(outPath, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const o = JSON.parse(line) as { file?: string; error?: string }
      if (o.file && !o.error) done.add(o.file)
    } catch {
      // 半行（写入被打断）跳过：宁可重跑一份，也别让坏行污染统计
    }
  }
  return done
}

/** 删掉上一次的失败记录，让续跑能重做它们（成功条目保留）。 */
function dropFailures(outPath: string): number {
  if (!existsSync(outPath)) return 0
  const lines = readFileSync(outPath, 'utf8').split('\n')
  const kept: string[] = []
  let dropped = 0
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const o = JSON.parse(line) as { error?: string }
      if (o.error) {
        dropped++
        continue
      }
    } catch {
      // 坏行也删：留着会让续跑跳过它
      dropped++
      continue
    }
    kept.push(line)
  }
  writeFileSync(outPath, kept.length ? `${kept.join('\n')}\n` : '')
  return dropped
}

/**
 * 廉价探路：`ocr=off` 读一次文本层，秒级、不写缓存。
 * 拿到体检结果再问 `recommendRoute`——直接按猜的路线解析会先白花几十秒 OCR。
 */
async function probeRoute(
  file: string,
  kind: SegmentMode,
): Promise<{ diag: LayerDiag; route: RouteDecision; pages: number }> {
  let diag: LayerDiag
  let pages = 0
  try {
    const p = await parseFile(file, { ocr: 'off', useCache: false })
    diag = p.text_layer ?? {
      verdict: 'usable' as const,
      pages: [],
      restorePages: [],
      reason: '（解析层没给出体检结果）',
    }
    pages = p.pages.length
  } catch (e) {
    // 纯扫描件在 ocr=off 下 0 字符 → EMPTY_DOCUMENT，这本身就是「要 OCR」的信号，不是错误
    if (!(e instanceof ParseError) || e.code !== 'EMPTY_DOCUMENT') throw e
    diag = {
      verdict: 'too_sparse',
      pages: [],
      restorePages: [],
      reason: '整份文档无文本层（ocr=off 时 0 字符）',
    }
    pages = e.pageCount ?? 0
  }
  return { diag, route: recommendRoute(diag, { kind }), pages }
}

interface FileRecord {
  file: string
  name: string
  bytes: number
  pages: number
  chars: number
  verdict: string
  route_ocr: string
  route_engine: string
  route_reason: string
  blocks: number
  block_chars: number[]
  page_from_to: Array<[number, number]>
  /** 逐页字符数：文档级判定只看「有没有一页够长」是不够的，得看得见分布 */
  page_chars: number[]
  /** 逐页判定（usable / mojibake / too_sparse） */
  page_verdicts: string[]
  /** 逐页汉字占比，两位小数 */
  page_han: number[]
  questions: number
  q_with_answer: number
  q_needs_review: number
  q_subs: number
  q_types: Record<string, number>
  llm_calls: number
  dropped: number
  dup_removed: number
  drifted: number
  retries: number
  escalated: boolean
  /** 为什么升级（交白卷 / 待复核过半） */
  escalate_reason?: string
  /** 升级前那一趟的数字：没有它就没法判断「换视觉重跑到底值不值」 */
  before_escalation?: { questions: number; needs_review: number; ms: number }
  issue_kinds: Record<string, number>
  ms: number
  error?: string
  saved?: Array<{
    type: string
    content: string
    answer: string
    options: string[]
    needs_review: boolean
    issues: string[]
    sub_questions: number
  }>
  dedup?: { with_candidates: number; llm_calls: number; duplicate: number; variant: number; sub: number; distinct: number; judge_failed: number }
  apply?: { created: number; skipped: number; merged: number; failed: number; md_errors: number }
  link?: { linked: number; links: number; low_confidence: number; skipped?: string }
}

/** 用视觉重解析整份文件，并把新的分块结果记进 rec（升级只有换引擎才叫升级）。 */
async function reparseVision(
  file: string,
  args: Args,
  rec: FileRecord,
): Promise<{ doc: Awaited<ReturnType<typeof parseFile>>; segs: Segment[] }> {
  const doc = await parseFile(file, {
    ocr: 'force',
    ocrEngine: 'vision',
    ...(args.dpi !== undefined ? { visionDpi: args.dpi } : {}),
    requireOcr: true,
  })
  const segs = segmentDocument(doc, args.mode)
  rec.blocks = segs.length
  rec.block_chars = segs.map((s) => s.text.length)
  rec.page_from_to = segs.map((s) => [s.page_from, s.page_to] as [number, number])
  return { doc, segs }
}

/** 看起来是网络/上游问题（不是这份 PDF 本身的问题）。 */
function isNetworkError(msg: string): boolean {
  return /fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network|timed ?out|timeout/i.test(msg)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * 连续几份都栽在网络上就歇一会儿。
 *
 * 上游实测会整段断几分钟：那时继续往下跑，只会一份接一份地撞墙，把后面 60 份全记成失败。
 * 歇 90 秒再试，多数抖动就过去了；真断到底的文件仍会被记成失败，下一轮 `--out` 续跑时重做。
 */
const NET_FAIL_PAUSE_MS = 90_000
const NET_FAIL_PAUSE_AFTER = 3

function blankRecord(file: string): FileRecord {
  return {
    file,
    name: basename(file),
    bytes: existsSync(file) ? statSync(file).size : 0,
    pages: 0,
    chars: 0,
    verdict: '',
    route_ocr: '',
    route_engine: '',
    route_reason: '',
    blocks: 0,
    block_chars: [],
    page_from_to: [],
    page_chars: [],
    page_verdicts: [],
    page_han: [],
    questions: 0,
    q_with_answer: 0,
    q_needs_review: 0,
    q_subs: 0,
    q_types: {},
    llm_calls: 0,
    dropped: 0,
    dup_removed: 0,
    drifted: 0,
    retries: 0,
    escalated: false,
    issue_kinds: {},
    ms: 0,
  }
}

async function runOne(
  file: string,
  args: Args,
  db: DB | null,
): Promise<FileRecord> {
  const t0 = Date.now()
  const rec = blankRecord(file)

  // ---- 选路 ----
  const { diag, route, pages: probePages } = await probeRoute(file, args.mode)
  rec.verdict = diag.verdict
  rec.route_ocr = route.ocr
  rec.route_engine = route.engine
  rec.route_reason = route.reason
  rec.pages = probePages

  if (args.phase === 'probe') {
    // probe 阶段只摸形状：页数/字数/判定，绝不去 OCR
    rec.chars = diag.pages.reduce((s, p) => s + p.length, 0)
    rec.page_chars = diag.pages.map((p) => p.length)
    rec.page_verdicts = diag.pages.map((p) => p.verdict)
    rec.page_han = diag.pages.map((p) => (p.length ? Math.round((p.metrics.han / p.length) * 100) / 100 : 0))
    rec.ms = Date.now() - t0
    return rec
  }

  // ---- 解析 ----
  let doc = await parseFile(file, {
    ocr: route.ocr,
    ocrEngine: route.engine,
    ...(args.dpi !== undefined ? { visionDpi: args.dpi } : {}),
    // 视觉失败不能降级成「没文字但继续跑」——那会把一份卷子静默导成 0 题
    ...(route.engine === 'vision' && route.ocr !== 'off' ? { requireOcr: true } : {}),
  })
  if (doc.markdown.trim().length === 0) throw new Error('解析结果为空（0 字视为失败）')
  rec.pages = doc.pages.length
  rec.chars = doc.markdown.length

  // ---- 分块 ----
  let segs: Segment[] = segmentDocument(doc, args.mode)
  rec.blocks = segs.length
  rec.block_chars = segs.map((s) => s.text.length)
  rec.page_from_to = segs.map((s) => [s.page_from, s.page_to] as [number, number])

  // ---- 抽题 ----
  // 交白卷也要能升级：0 题会绕过下面的待复核率闸门（那条要「有题」才算比例），
  // 所以它不是跳过，而是另一条升级路径的入口。
  let res: ExtractResult
  try {
    res = await extractQuestions(segs)
  } catch (e) {
    const blank = e instanceof LLMError && e.code === 'LLM_NO_QUESTION'
    if (!blank) throw e
    const esc = shouldEscalateOnEmpty({ engine: route.engine })
    if (!esc.escalate) throw e
    rec.escalated = true
    rec.escalate_reason = esc.reason
    rec.before_escalation = { questions: 0, needs_review: 0, ms: Date.now() - t0 }
    ;({ doc, segs } = await reparseVision(file, args, rec))
    // 再交一次白卷就真的失败：不拦住会变成「视觉路线也 0 题」的静默循环
    res = await extractQuestions(segs)
  }

  // ---- 下游升级闸门：抽完发现大半是猜的，换视觉重跑 ----
  if (route.engine !== 'vision' && res.questions.length > 0) {
    const esc = shouldEscalateToVision(res.questions)
    if (esc.escalate) {
      rec.escalated = true
      rec.escalate_reason = esc.reason
      rec.before_escalation = {
        questions: res.questions.length,
        needs_review: res.questions.filter((q) => q.needs_review).length,
        ms: Date.now() - t0,
      }
      ;({ doc, segs } = await reparseVision(file, args, rec))
      res = await extractQuestions(segs)
    }
  }

  rec.questions = res.questions.length
  for (const q of res.questions) {
    rec.q_types[q.type] = (rec.q_types[q.type] ?? 0) + 1
    if (q.answer) rec.q_with_answer++
    if (q.needs_review) rec.q_needs_review++
    if (q.sub_questions?.length) rec.q_subs++
  }
  rec.llm_calls = res.stats.llm_calls
  rec.dropped = res.stats.dropped
  rec.dup_removed = res.stats.duplicates_removed
  rec.drifted = res.stats.drifted
  rec.retries = res.stats.retries
  for (const i of res.issues) rec.issue_kinds[i.kind] = (rec.issue_kinds[i.kind] ?? 0) + 1

  // 题目快照存盘：后面做跨文件查重分析直接吃它，不用再花一遍 OCR + 抽题
  rec.saved = res.questions.map((q) => ({
    type: q.type,
    content: q.content,
    answer: q.answer,
    options: q.options,
    needs_review: Boolean(q.needs_review),
    issues: q.issues ?? [],
    sub_questions: q.sub_questions?.length ?? 0,
  }))

  if (args.phase === 'extract' || !db) {
    rec.ms = Date.now() - t0
    return rec
  }

  // ---- 查重判定 ----
  const embCfg = loadEmbeddingConfig()
  const embed =
    embCfg.provider !== 'mock' && embCfg.apiKey
      ? (t: string): Promise<number[]> => embedText(embCfg, t, 'query')
      : undefined
  let decisions: Awaited<ReturnType<typeof dedupeQuestions>>['decisions'] | null = null
  if (!args.noDedup) {
    const dr = await dedupeQuestions(db, res.questions, { ...(embed ? { embed } : {}) })
    decisions = dr.decisions
    rec.dedup = {
      with_candidates: dr.stats.with_candidates,
      llm_calls: dr.stats.llm_calls,
      duplicate: dr.decisions.filter((d) => d.verdict === 'duplicate').length,
      variant: dr.decisions.filter((d) => d.verdict === 'variant').length,
      sub: dr.decisions.filter((d) => d.verdict === 'sub_question').length,
      distinct: dr.decisions.filter((d) => d.verdict === 'distinct').length,
      judge_failed: dr.stats.judge_failed,
    }
  }

  // ---- 挂载（只挂会落库的题）----
  const linkIdx: number[] = []
  let linkRes: Awaited<ReturnType<typeof linkQuestions>> | null = null
  if (!args.noLink) {
    for (let i = 0; i < res.questions.length; i++) {
      const v = decisions?.find((d) => d.index === i)?.verdict
      if (v === 'duplicate' || v === 'sub_question') continue
      linkIdx.push(i)
    }
    if (linkIdx.length > 0) {
      try {
        linkRes = await linkQuestions(
          db,
          linkIdx.map((i) => {
            const q = res.questions[i]!
            return { content: q.content, options: q.options, ...(q.answer ? { answer: q.answer } : {}), type: q.type }
          }),
          {},
        )
        rec.link = {
          linked: linkRes.stats.linked,
          links: linkRes.stats.links,
          low_confidence: linkRes.stats.low_confidence,
        }
      } catch (e) {
        rec.link = { linked: 0, links: 0, low_confidence: 0, skipped: (e as Error).message }
      }
    }
  }

  // ---- 落库 ----
  if (args.apply) {
    const r = applyQuestions(db, res.questions, {
      sourceHash: doc.content_hash,
      ...(decisions ? { dedup: decisions } : {}),
    })
    rec.apply = {
      created: r.created,
      skipped: r.skipped,
      merged: r.merged,
      failed: r.items.filter((i) => i.status === 'failed').length,
      md_errors: r.md_errors,
    }
    if (linkRes && linkRes.stats.links > 0) {
      const idByIndex = new Map<number, string>()
      for (const it of r.items) {
        if (it.status === 'created' && it.question_id) idByIndex.set(it.index, it.question_id)
      }
      const w = applyLinks(db, linkRes.decisions, (i) => idByIndex.get(linkIdx[i] ?? -1), {})
      if (rec.link) rec.link.links = w.links
    }
  }

  rec.ms = Date.now() - t0
  return rec
}

function fmtCounts(c: Record<string, number>): string {
  return Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const args = parseArgs(process.argv.slice(2))

  let all: string[]
  if (args.list) {
    all = readFileSync(args.list, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  } else {
    all = findPdfs(args.dir ?? '.')
  }
  let files = all
  const only = args.only
  if (only) files = files.filter((f) => f.includes(only))
  if (args.limitFiles) files = files.slice(0, args.limitFiles)

  // 上一轮被上游故障打断的文件，这一轮重做：否则「跑完 70 份」里混着一批空记录
  const retried = dropFailures(args.out)
  if (retried) console.log(`  上一轮有 ${retried} 条失败记录，本次重做`)
  const done = loadDone(args.out)
  const todo = files.filter((f) => !done.has(f))
  console.log(
    `普查来源 ${args.dir ?? args.list}\n  PDF ${all.length} 份 / 本次 ${files.length} 份 / 已完成 ${files.length - todo.length} 份 / 待跑 ${todo.length} 份` +
      `\n  阶段 ${args.phase}${args.apply ? '（会落库）' : '（不落库）'} / 输出 ${args.out}`,
  )
  mkdirSync(dirname(args.out), { recursive: true })

  // 生产库副本作为普查目标：普查会往里写几百道题，绝不能打在真库上
  let db: DB | null = null
  if (args.phase === 'full') {
    db = openDatabase(args.dbPath)
  }

  let ok = 0
  let failed = 0
  let netFails = 0
  try {
    for (let i = 0; i < todo.length; i++) {
      const f = todo[i]!
      const tag = `[${i + 1}/${todo.length}]`
      const shortName = args.dir ? relative(args.dir, f) : basename(f)
      const t0 = Date.now()
      try {
        const rec = await runOne(f, args, db)
        appendFileSync(args.out, `${JSON.stringify(rec)}\n`)
        ok++
        netFails = 0
        const flags: string[] = []
        const probePhase = args.phase === 'probe'
        if (rec.escalated) {
          const b = rec.before_escalation
          flags.push(
            b
              ? `升级=视觉（前 ${b.needs_review}/${b.questions} → 后 ${rec.q_needs_review}/${rec.questions} 待复核）`
              : '升级=视觉',
          )
        }
        if (rec.retries) flags.push(`重试${rec.retries}`)
        if (rec.q_needs_review) flags.push(`待复核${rec.q_needs_review}`)
        // probe 阶段压根没抽题，报「0 题」是噪声
        if (rec.questions === 0 && !probePhase) flags.push('★0题')
        const extra = flags.length ? `  ⚠ ${flags.join(' ')}` : ''
        if (args.phase === 'probe') {
          console.log(
            `${tag} ${shortName}｜${rec.pages}页 ${rec.chars}字[${rec.page_chars.join("|")}]｜${rec.verdict} → ocr=${rec.route_ocr}/${rec.route_engine}${extra}`,
          )
        } else {
          const parts = [
            `${rec.pages}页`,
            `${rec.blocks}块`,
            `★${rec.questions}题`,
            `答案${rec.q_with_answer}`,
            `小问${rec.q_subs}`,
            `${(rec.ms / 1000).toFixed(0)}s`,
          ]
          if (rec.dedup) parts.push(`判重${rec.dedup.duplicate}/变式${rec.dedup.variant}/并入${rec.dedup.sub}`)
          if (rec.apply) parts.push(`落库${rec.apply.created} 跳过${rec.apply.skipped} 并入${rec.apply.merged}`)
          if (rec.link) parts.push(`挂载${rec.link.links}`)
          console.log(
            `${tag} ${shortName}｜${rec.verdict}→${rec.route_ocr}/${rec.route_engine}｜${parts.join(' ')}${extra}`,
          )
          if (Object.keys(rec.issue_kinds).length) {
            console.log(`      issues：${fmtCounts(rec.issue_kinds)}`)
          }
        }
      } catch (e) {
        failed++
        const rec = blankRecord(f)
        rec.ms = Date.now() - t0
        rec.error = (e as Error).message
        // 失败也要落一条：下次续跑会跳过它，但统计里它得占一个位置，否则「70 份跑完」是假的
        appendFileSync(args.out, `${JSON.stringify(rec)}\n`)
        console.log(`${tag} ${shortName}｜✗ ${rec.error}`)
        // 连续栽在网络上 = 上游在断线，不是这份 PDF 的问题：歇一会儿，别把后面全烧掉
        if (isNetworkError(rec.error)) netFails++
        else netFails = 0
        if (netFails >= NET_FAIL_PAUSE_AFTER) {
          console.log(`  ⏸ 连续 ${netFails} 份栽在网络上，等 ${NET_FAIL_PAUSE_MS / 1000}s 再继续`)
          await sleep(NET_FAIL_PAUSE_MS)
          netFails = 0
        }
      }
    }
  } finally {
    if (db) closeDatabase()
  }
  console.log(`\n完成：成功 ${ok} / 失败 ${failed}`)
}

main().catch((e) => {
  console.error(`\n失败：${(e as Error).message}`)
  process.exit(1)
})
