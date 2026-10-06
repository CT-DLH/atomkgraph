// 判定层编排：召回 → LLM 结构化决策。
//
// 这是「召回 / 判定」拆分的落点：
//   召回层负责**把候选从 N 降到 10**（多路融合，不做判断）；
//   本层负责**从 10 里挑对并决定动作**（LLM，输出结构化结果）。
// 任何一层不可用时都能降级：向量不可用 → 词法+标题+标签仍可召回；
// LLM 不可用 → 返回候选列表，由人在 UI 上决定。

import type { SettingsService } from './settings-service.js'
import type { RecallHit, RecallInput, RecallService, ChannelDiagnostic } from './recall-service.js'
import {
  buildJudgeMessages,
  parseJudgeDecision,
  validateDecision,
  type JudgeCandidate,
  type JudgeDecision,
} from '../llm/judge-prompt.js'
import { chat, loadConfig } from '../llm/client.js'

export interface ProposeInput extends RecallInput {
  /** 覆盖召回数量上限。 */
  limit?: number
  /** 强制跳过 LLM 判定（只拿候选）。 */
  skipJudge?: boolean
}

export interface ProposeResult {
  /** LLM 决策；未启用或调用失败时为 null（此时只有候选可用）。 */
  decision: JudgeDecision | null
  candidates: RecallHit[]
  diagnostics: ChannelDiagnostic[]
  /** 召回融合出的候选总数（截断前）。 */
  merged: number
  /** 判定未产出的原因。 */
  judge_error?: string
}

export class JudgeService {
  constructor(
    private recall: RecallService,
    private settings: SettingsService,
  ) {}

  /** 召回 + 判定一步到位（R7 propose 的核心）。 */
  async propose(input: ProposeInput): Promise<ProposeResult> {
    const cfg = this.settings.get()
    const r = await this.recall.recall(input, input.limit)

    const base: ProposeResult = {
      decision: null,
      candidates: r.candidates,
      diagnostics: r.diagnostics,
      merged: r.merged,
    }

    if (!cfg.judge.enabled || input.skipJudge) {
      base.judge_error = cfg.judge.enabled ? '已按请求跳过判定' : '判定层已在设置中关闭'
      return base
    }

    const candidates: JudgeCandidate[] = r.candidates.map((c, i) => ({
      index: i + 1,
      knowledge_id: c.knowledge_id,
      title: c.title,
      path: c.path,
      tags: c.tags,
      excerpt: c.excerpt,
      sources: c.sources,
    }))

    try {
      const messages = buildJudgeMessages({
        title: input.title,
        content: input.content,
        tags: input.tag_ids,
        candidates,
      })
      const llm = loadConfig('CHAT')
      const raw = await chat(llm, messages, { json: true, maxTokens: 600 })
      const parsed = parseJudgeDecision(raw)
      if (!parsed) {
        base.judge_error = '模型未返回可解析的 JSON，已降级为只给候选'
        return base
      }
      const validIds = new Set(r.candidates.map((c) => c.knowledge_id))
      const checked = validateDecision(parsed, validIds)
      if (!checked) {
        base.judge_error = '模型给出的目标节点不在候选内（疑似编造 id），已降级为只给候选'
        return base
      }
      base.decision = checked
      return base
    } catch (e) {
      base.judge_error = `判定调用失败：${(e as Error).message}`
      return base
    }
  }
}
