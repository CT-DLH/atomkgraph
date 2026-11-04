// 题目概述生成服务（R19）。
//
// 与 ExplainService 同构：生成能力通过 `QuestionSummaryFn` 依赖注入，
// 生产用 LLM、测试传 mock；本服务只负责「取题 → 生成 → 落库」的编排。

import type { DB } from '../db/connection.js'
import type { Question, QuestionType } from '@atomkgraph/shared'
import { QuestionRepository } from '../repositories/question-repo.js'
import { bigrams, normalizeForMatch } from './recall-service.js'
import {
  QUESTION_SUMMARY_SYSTEM_PROMPT,
  buildQuestionSummaryPrompt,
  cleanSummary,
  summaryContextOf,
  type QuestionSummaryContext,
} from '../llm/question-summary-prompt.js'
import { chat, loadConfig, type LLMConfig } from '../llm/client.js'

/** 概述生成函数签名：给定题目上下文，返回一句话概述。 */
export type QuestionSummaryFn = (ctx: QuestionSummaryContext) => Promise<string>

/**
 * 基于 LLM 的默认概述器。
 *
 * **未配置 LLM 时直接抛错**而不是走 `chat()` 的 mock 分支：mock 会返回
 * 固定占位串，若静默写库就等于把垃圾写进题目，比不生成更糟。
 */
export function createLlmSummaryFn(cfg?: LLMConfig): QuestionSummaryFn {
  return async (ctx: QuestionSummaryContext) => {
    const conf = cfg ?? loadConfig('CHAT')
    if (conf.provider === 'mock' || !conf.apiKey) {
      throw new Error('未配置 LLM（LLM_CHAT_PROVIDER / API key），无法生成概述')
    }
    const raw = await chat(
      conf,
      [
        { role: 'system', content: QUESTION_SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: buildQuestionSummaryPrompt(ctx) },
      ],
      { maxTokens: 256 },
    )
    return cleanSummary(raw)
  }
}

export interface SummaryResult {
  question_id: string
  ok: boolean
  summary?: string
  error?: string
}

export interface BatchSummaryResult {
  /** 匹配到的题目总数（截断前）。 */
  candidates: number
  /** 本次实际处理的题目数（受 limit 限制）。 */
  total: number
  generated: number
  failed: number
  skipped: number
  results: SummaryResult[]
}

export class QuestionService {
  private repo: QuestionRepository

  constructor(
    db: DB,
    private summaryFn: QuestionSummaryFn = createLlmSummaryFn(),
  ) {
    this.repo = new QuestionRepository(db)
  }

  /** 为单道题生成概述并落库；题目不存在返回 null。 */
  async generateSummary(questionId: string): Promise<SummaryResult | null> {
    const q = this.repo.findById(questionId)
    if (!q) return null
    try {
      const summary = await this.summaryFn(summaryContextOf(q))
      if (!summary) return { question_id: questionId, ok: false, error: '模型返回空概述' }
      this.repo.update(questionId, { summary })
      return { question_id: questionId, ok: true, summary }
    } catch (e) {
      return { question_id: questionId, ok: false, error: (e as Error).message }
    }
  }

  /**
   * 批量为题目生成概述。
   *
   * 缺省只处理「还没有概述」的题（幂等、可反复调用补齐）；
   * `force: true` 才覆盖已存在的概述。串行执行，避免触发 API 限流；
   * `limit` 限制单次处理数量（防止一次打爆配额）。
   */
  async generateSummaries(
    ids?: string[],
    opts: { force?: boolean; limit?: number } = {},
  ): Promise<BatchSummaryResult> {
    const candidates = ids && ids.length > 0
      ? ids.map((id) => this.repo.findById(id)).filter((q): q is NonNullable<typeof q> => !!q)
      : this.repo.findAll()
    const all = opts.limit && opts.limit > 0 ? candidates.slice(0, opts.limit) : candidates
    const out: BatchSummaryResult = {
      candidates: candidates.length,
      total: all.length,
      generated: 0,
      failed: 0,
      skipped: 0,
      results: [],
    }
    for (const q of all) {
      if (!opts.force && q.summary.trim().length > 0) {
        out.skipped++
        continue
      }
      const r = await this.generateSummary(q.question_id)
      if (!r) {
        out.failed++
        continue
      }
      out.results.push(r)
      if (r.ok) out.generated++
      else out.failed++
    }
    return out
  }

  /**
   * 查找与「待录入题目」相似的已有题目（题库查重，R12 精简版）。
   *
   * 只做**候选召回**，不做判定——判定交给调用方（AI / 人）。理由与 R7 相同：
   * 没有任何单一信号能可靠区分「该判重」与「该新增」，硬编码阈值只会误判。
   *
   * 打分：题干 bigram 的 Dice 系数（0~1），中文短文本比 3-gram 有效得多
   * （`bigrams` 的注释里有实测依据）。题库规模小，全表打分足够快，**不依赖 embedding**，
   * 因此无需配置 API key 也能用。
   *
   * @param input.content     待查题干（必填）
   * @param input.options     待查选项（可选，参与打分但权重较低）
   * @param input.answer      待查答案（可选，完全相同则加分）
   * @param input.excludeId   排除自身（编辑已有题时）
   * @param input.limit       最多返回几条，默认 5
   * @param input.minScore    低于此分不返回，默认 0.25
   */
  findSimilar(input: {
    content: string
    options?: string[]
    answer?: string
    type?: QuestionType
    excludeId?: string
    limit?: number
    minScore?: number
  }): SimilarQuestion[] {
    const limit = input.limit ?? 5
    const minScore = input.minScore ?? 0.25
    const probe = normalizeForMatch(input.content)
    if (!probe) return []
    const probeGrams = bigramSet(input.content)
    if (probeGrams.size === 0) return []

    const scored: SimilarQuestion[] = []
    for (const q of this.repo.findAll()) {
      if (q.question_id === input.excludeId) continue
      const grams = bigramSet(q.content)
      if (grams.size === 0) continue
      // Dice 系数：2|A∩B| / (|A|+|B|)
      let inter = 0
      for (const g of probeGrams) if (grams.has(g)) inter++
      let score = (2 * inter) / (probeGrams.size + grams.size)

      // 答案完全相同 = 强信号（同一道题的两个抄本常换标点但答案一致）
      const sameAnswer =
        !!input.answer &&
        normalizeForMatch(input.answer) === normalizeForMatch(q.answer) &&
        normalizeForMatch(q.answer).length > 0
      if (sameAnswer) score = Math.min(1, score + 0.1)

      if (score < minScore) continue
      scored.push({
        question_id: q.question_id,
        content: q.content,
        type: q.type,
        answer: q.answer,
        options: q.options,
        summary: q.summary,
        score: Math.round(score * 1000) / 1000,
        same_answer: sameAnswer,
        relate_knowledge_ids: q.relate_knowledge_ids,
      })
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit)
  }
}

/** `findSimilar` 的一条候选。 */
export interface SimilarQuestion {
  question_id: string
  /** 题干全文（调用方据此判断是否重复，因此不截断）。 */
  content: string
  type: QuestionType
  answer: string
  options: string[]
  summary: string
  /** 题干 bigram 的 Dice 系数（0~1）；答案相同时已加成。 */
  score: number
  /** 答案与待查题目完全一致（强信号）。 */
  same_answer: boolean
  relate_knowledge_ids: string[]
}

/** 归一后的 bigram 集合（去重后用于 Dice 系数）。 */
function bigramSet(text: string): Set<string> {
  return new Set(bigrams(text))
}
