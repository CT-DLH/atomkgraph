// 写入层（题目链路最后一步）：查重判定 → 挂知识点 → 落库 → 写挂载边
//
// 为什么单独成模块：题目有两个入口（单文件 `question-ingest`、按卷组 `group-ingest`），
// 写入是**唯一不能有两份实现**的一步。两份实现迟早会在「哪些题不挂载」「批次号怎么编」
// 「账不平怎么办」上分叉，而分叉的后果是重复题目或错挂，事后极难查。
//
// 同一条代码路径同时承担 dry-run 和真写（`apply:false` 只跳过最后两个写动作）：
// 预览必须是「同一份决策的另一半」，不能是另一套算出来的估计值——否则
// 「预览说会挂 6 条，真跑挂上 2 条」这种差异永远查不出来。

import type { DB } from '../db/connection.js'
import type { ExtractedQuestion, ChatFn } from './extract.js'
import { QuestionRepository } from '../repositories/question-repo.js'
import { applyQuestions, type ApplyResult } from './apply.js'
import { dedupeQuestions, type DedupeResult } from './dedupe.js'
import { applyLinks, linkQuestions, resolveScopeId, type ApplyLinkResult, type LinkResult } from './link.js'
import { questionSkeleton } from '../question-normalize.js'
import { embedText, loadEmbeddingConfig } from '../llm/embedding.js'

export interface CommitOptions {
  db: DB
  questions: ExtractedQuestion[]
  /**
   * 来源身份：单文件传文件 hash，卷组传「组内各文件 hash 拼起来再 hash」。
   * 会编进批次号前缀（`imp_<hash16>_<时间>`），上层靠它判断「这批导过没有」。
   */
  sourceHash: string
  /** true = 真写库；false = 只做查重与挂载预览 */
  apply: boolean
  /** true = 忽略查重强制新建（同时关掉查重判定，因为它的结论注定要作废） */
  force?: boolean
  dedup?: boolean
  /** 逐题打印召回候选与判词 */
  debugDedup?: boolean
  link?: boolean
  linkScope?: string
  linkOverwrite?: boolean
  linkMinConfidence?: number
  /**
   * 判重跳过的题里，如果库里那条 answer 为空、这次拿到了答案，就补进去。
   * 默认开（只填空，不动非空）；`--no-backfill` 关。
   */
  backfillAnswers?: boolean
  /**
   * 测试注入：同时替换查重与挂载用的模型。
   * 「挂载决策的下标 → 题目 id」这层映射只有用假模型才能稳定验证——
   * 真模型不会每次都给同样的 picks，测出来的是它今天的心情。
   */
  chat?: ChatFn
  /** 进度输出；默认不打印（CLI 传 console.log） */
  log?: (line: string) => void
}

export interface CommitReport {
  dedup: DedupeResult | null
  link: LinkResult | null
  applied: ApplyResult | null
  linkWrite: ApplyLinkResult | null
  /** 判重跳过但补上答案的题数 */
  backfilled: number
  /**
   * 必须让人看见的失败（账不平、挂载整体失败）。
   * 非空时调用方应把退出码置 1——「报告说成功、其实少了一题」比直接报错更难查。
   */
  problems: string[]
}

function fmtCounts(c: Record<string, number>): string {
  return Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')
}

export async function commitQuestions(opts: CommitOptions): Promise<CommitReport> {
  const log = opts.log ?? ((): void => {})
  const { db, questions } = opts
  const problems: string[] = []
  let dedupRes: DedupeResult | null = null
  let linkRes: LinkResult | null = null
  let applied: ApplyResult | null = null
  let linkWrite: ApplyLinkResult | null = null

  // ---- 查重判定 ----
  // `force` 与查重互斥：强制新建时判定结论注定作废，跑一遍只是白烧模型调用。
  if (opts.dedup !== false && !opts.force) {
    const embCfg = loadEmbeddingConfig()
    const embed =
      embCfg.provider !== 'mock' && embCfg.apiKey
        ? (t: string): Promise<number[]> => embedText(embCfg, t, 'query')
        : undefined
    log(`\n[查重] 骨架召回${embed ? ' + 向量近邻' : '（向量关闭：未配 embedding key）'}`)
    const t = Date.now()
    dedupRes = await dedupeQuestions(db, questions, {
      ...(embed ? { embed } : {}),
      ...(opts.chat ? { chat: opts.chat } : {}),
    })
    log(
      `  ${dedupRes.stats.with_candidates}/${questions.length} 题有候选 / 判定 ${dedupRes.stats.llm_calls} 次 / ` +
        `${dedupRes.stats.downgraded} 条降级 / ${dedupRes.stats.judge_failed} 条判定失败 / ` +
        `${((Date.now() - t) / 1000).toFixed(1)}s`,
    )
    for (const d of dedupRes.decisions) {
      if (d.verdict === 'distinct') continue
      const tag = { duplicate: '判重', sub_question: '并小问', variant: '变式' }[d.verdict]
      log(`  · #${d.index + 1} ${tag} → ${d.target_id}：${d.reason}`)
    }
    if (opts.debugDedup) {
      for (const d of dedupRes.decisions) {
        const q = questions[d.index]
        const top = d.candidates
          .slice(0, 3)
          .map((c) => `${c.question_id.slice(0, 10)}(${c.via} ${c.similarity.toFixed(2)})`)
          .join(' ')
        log(`  · #${d.index + 1} ${d.verdict} [候选 ${d.candidates.length}: ${top || '无'}] ${d.reason}`)
        // 打印**骨架**而不是原文：召回就是按骨架等值做的，看原文看不出「为什么召回到它」
        log(`      自身骨架：${q ? questionSkeleton(q.content).slice(0, 36) : ''}`)
      }
    }
    const dupCount = dedupRes.decisions.filter((d) => d.verdict === 'duplicate').length
    const newCount = dedupRes.decisions.filter((d) => d.verdict === 'distinct').length
    if (dupCount || newCount) log(`  （将跳过 ${dupCount} 题、新建 ${newCount} 题，其余为变式/合并）`)

    // 判定失败 = 「不知道」，降级成 distinct（新建）是保守方向的**错**：多一道重复题，
    // 而且它和原题指纹不同、骨架也差一点，之后只能靠体检人工捞。
    // 所以必须点名是哪几道——只报一个「3 条判定失败」的计数，等于没说。
    const unsure = dedupRes.decisions.filter(
      (d) => d.reason.includes('判定失败') || d.reason.includes('无法解析'),
    )
    if (unsure.length > 0) {
      const which = unsure.map((d) => `#${d.index + 1}`).join('、')
      log(`  ⚠ ${unsure.length} 题判定失败、已按新题处理（可能是重复题）：${which}`)
      if (opts.apply) {
        problems.push(`${unsure.length} 题查重判定失败但已按新题写入（${which}），需人工核对`)
      }
    }
  }

  // ---- 挂知识点 ----
  // 只挂「会新建」的题：判重的题不落库；并小问的题已经挂在目标题上（目标题自己会挂）。
  //
  // `linkIdx` 是**本模块最危险的一处**：linkQuestions 返回的 decision.index 是
  // 「传进去那个数组的下标」，不是题目下标。任何地方忘了这层映射，挂载边就会整体错位
  // 到别的题上，而且统计数字（linked/links）看起来完全正常。
  const linkIdx: number[] = []
  if (opts.link !== false) {
    for (let i = 0; i < questions.length; i++) {
      const v = dedupRes?.decisions.find((d) => d.index === i)?.verdict
      if (v === 'duplicate' || v === 'sub_question') continue
      linkIdx.push(i)
    }
  }
  if (linkIdx.length > 0) {
    log(`\n[挂载] 题目 → 知识点（${opts.linkScope ? `范围「${opts.linkScope}」` : '整棵树'}）`)
    const t = Date.now()
    try {
      linkRes = await linkQuestions(
        db,
        linkIdx.map((i) => {
          const q = questions[i]!
          return {
            content: q.content,
            options: q.options,
            ...(q.answer ? { answer: q.answer } : {}),
            type: q.type,
          }
        }),
        {
          ...(opts.linkScope ? { scopeId: resolveScopeId(db, opts.linkScope) } : {}),
          ...(opts.linkMinConfidence !== undefined ? { minConfidence: opts.linkMinConfidence } : {}),
          ...(opts.chat ? { chat: opts.chat } : {}),
          overwrite: opts.linkOverwrite === true,
        },
      )
    } catch (e) {
      // 树太大 / 知识库为空 / scope 写错：报错但不阻断落库——挂载是增值步骤
      log(`  ⚠ 跳过挂载：${(e as Error).message}`)
      problems.push(`挂载整体失败：${(e as Error).message}`)
    }
    if (linkRes) {
      for (const d of linkRes.decisions) {
        const qi = (linkIdx[d.index] ?? 0) + 1
        const body = d.picks.length
          ? d.picks.map((p) => `${p.path}（${p.confidence.toFixed(2)}）`).join('；')
          : d.note || '没有合适的知识点节点'
        log(`  · #${qi} ${body}`)
      }
      log(
        `  挂载 ${linkRes.stats.linked}/${linkIdx.length} 题 / ${linkRes.stats.links} 条边 / ` +
          `无效编号 ${linkRes.stats.invalid} / 把握不足 ${linkRes.stats.low_confidence} / ` +
          `${linkRes.stats.nodes} 个候选节点 / ${((Date.now() - t) / 1000).toFixed(1)}s`,
      )
    }
  }

  if (!opts.apply) {
    log('\n(dry-run) 未写库。确认无误后加 --apply')
    return { dedup: dedupRes, link: linkRes, applied: null, linkWrite: null, backfilled: 0, problems }
  }

  // ---- 落库 ----
  applied = applyQuestions(db, questions, {
    force: opts.force === true,
    sourceHash: opts.sourceHash,
    ...(dedupRes ? { dedup: dedupRes.decisions } : {}),
  })
  const failed = applied.items.filter((i) => i.status === 'failed')
  log(
    `\n落库：created=${applied.created} skipped=${applied.skipped} merged=${applied.merged} failed=${failed.length} ` +
      `md_errors=${applied.md_errors} batch=${applied.batch_id}`,
  )
  for (const it of applied.items) {
    if (it.note) {
      log(`  · #${it.index + 1} ${it.status}${it.existing_id ? ` → ${it.existing_id}` : ''}：${it.note}`)
    }
  }
  for (const f of failed.slice(0, 5)) log(`  ✗ item#${f.index}: ${f.error}`)
  // 账要平：每一题都必须有归宿（新建 / 跳过 / 并入 / 失败），少一条就是静默丢弃
  if (applied.created + applied.skipped + applied.merged + failed.length !== questions.length) {
    problems.push(
      `账不平：${questions.length} 题 → created ${applied.created} + skipped ${applied.skipped} + ` +
        `merged ${applied.merged} + failed ${failed.length}`,
    )
  }
  if (applied.md_errors > 0) log(`  ⚠ ${applied.md_errors} 处公式渲染报错，前端会显示原文兜底`)

  // ---- 给已存在的题补答案 ----
  // 判重跳过的题不新建是对的，但它们**可能原本就没有答案**：上一轮把「试题卷」单独导入时，
  // 答案还在同目录另一个 PDF 里，那批题就带着空 answer 躺进了库（实测全库 14 道无答案题，
  // 11 道来自第一届非数学专业类）。这一轮既然拿到了答案，就该补上，否则「答案配对」
  // 只对新题生效，存量永远修不好。
  //
  // 只补「库里那题答案为空」的：非空一律不动——那可能是人工改过的，机器不能覆盖。
  // 走 repo.update 而不是裸 SQL：要留 revision 快照，前端能看到「这道题的答案是补进来的」。
  let backfilled = 0
  if (opts.backfillAnswers !== false) {
    const repo = new QuestionRepository(db)
    for (const it of applied.items) {
      if (it.status !== 'skipped' || !it.existing_id) continue
      const fresh = questions[it.index]
      if (!fresh || (!fresh.answer.trim() && !fresh.analysis?.trim())) continue
      const cur = repo.findById(it.existing_id)
      if (!cur || cur.answer.trim()) continue
      const patch: { answer?: string; analysis?: string } = {}
      if (fresh.answer.trim()) patch.answer = fresh.answer
      if (fresh.analysis?.trim() && !cur.analysis.trim()) patch.analysis = fresh.analysis
      if (Object.keys(patch).length === 0) continue
      if (repo.update(it.existing_id, patch)) backfilled++
    }
    if (backfilled > 0) {
      log(`  答案补写：${backfilled} 题（原来无答案，用本次材料补齐；已有答案一律不改）`)
    }
  }

  // ---- 写挂载边 ----
  // 题目 id 只在落库之后才知道：决策按「参与挂载的输入下标」记，这里映射回 question_id
  if (linkRes && linkRes.stats.links > 0) {
    const idByIndex = new Map<number, string>()
    for (const it of applied.items) {
      if (it.status === 'created' && it.question_id) idByIndex.set(it.index, it.question_id)
    }
    linkWrite = applyLinks(db, linkRes.decisions, (i) => idByIndex.get(linkIdx[i] ?? -1), {
      overwrite: opts.linkOverwrite === true,
    })
    log(
      `  挂载写入：${linkWrite.links} 条边 / ${linkWrite.questions} 题` +
        (linkWrite.missing ? `（${linkWrite.missing} 题未落库，跳过）` : ''),
    )
  }

  return { dedup: dedupRes, link: linkRes, applied, linkWrite, backfilled, problems }
}

/**
 * 批次号前缀：上层用它判断「这批导过没有」。
 *
 * 放在这里而不是各自 CLI 里，是为了让「单文件」和「卷组」用同一个口径——
 * 两边算出来不同的话，同一批内容会既拦不住重复导入、又互相当成新批次。
 */
export function batchPrefix(sourceHash: string): string {
  return `imp_${sourceHash.slice(0, 16)}_`
}

/** 查这个来源在库里已有的批次（空数组 = 没导过）。 */
export function priorImports(db: DB, sourceHash: string): Array<{ batch: string; n: number }> {
  return db
    .prepare(
      'SELECT import_batch AS batch, COUNT(*) AS n FROM question ' +
        'WHERE import_batch LIKE ? AND deleted_at IS NULL GROUP BY import_batch',
    )
    .all(`${batchPrefix(sourceHash)}%`) as Array<{ batch: string; n: number }>
}
