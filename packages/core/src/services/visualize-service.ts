// 知识点可视化服务（R60）：判定 → 生成 → 审核 → 落库。
//
// 为什么是一条独立的服务，而不是塞进 KnowledgeService：
//   它是**流程编排**（两次 LLM 调用 + 一次重试 + 一次写回），
//   而 KnowledgeService 是**不变量守卫**（归一、限值、版本、md_check）。
//   混在一起会让「写库」这条最需要被信任的路径带上 LLM 的不确定性。
//
// 三段的分工是这一版刻意设计的核心：
//   ① 判定（LLM，默认 false）：说不出「可交互的对象是什么」就不做。
//   ② 生成（LLM）：只输出裸 HTML + 三行注释头，不套 JSON（见 visualize-prompt 的说明）。
//   ③ 审核（代码）：体积 / 外链 / 有没有交互 / 有没有 HTML，全部机械判定。
//   ③ 存在的理由：模型自称「做了一份交互演示」是最不可信的断言。假可视化
//   （把正文分段抄进 <p>）只有代码能识别——它在语义上完全合法，在语法上完全不合格。
//
// 落库一律走 `KnowledgeService.update` 的 `visualization_upsert` 单条通道，
// 而不是整组替换 `visualizations`：这样「这一轮只新增一条」不会把别人做的
// （或上一轮做的）可视化挤掉，也不会因为一次重跑把整组抹平。

import type { KnowledgeVisual } from '@atomkgraph/shared'
import type { DB } from '../db/connection.js'
import { KnowledgeRepository } from '../repositories/knowledge-repo.js'
import { KnowledgeService } from './knowledge-service.js'
import { chatDetailed, loadVisualizeConfig, LLMError, type LLMConfig, type ChatResult, type ChatMessage } from '../llm/client.js'
import { withTransientRetry } from '../llm/retry.js'
import {
  VIZ_JUDGE_SYSTEM_PROMPT,
  VIZ_GEN_SYSTEM_PROMPT,
  VizRejectError,
  buildVizJudgePrompt,
  buildVizGenPrompt,
  parseVizVerdict,
  parseVizArtifact,
  type VizVerdict,
  type VizArtifact,
} from '../llm/visualize-prompt.js'

/**
 * 判定阶段两次调用的预算。
 *
 * 第一次 1024：判定正文只有 150 字上下，够用且便宜。
 * 第二次 4096：**给的是思维链的余量**，不是正文的余量。见 `runJudge` 的注释——
 * 「正文为空但 finish_reason=stop」这种失败按截断判据完全看不见，只有靠空正文重试兜住。
 */
const JUDGE_MAX_TOKENS = 1024
const JUDGE_RETRY_MAX_TOKENS = 4096

/**
 * 生成阶段的超时（毫秒）。
 *
 * **必须显式给**，不能吃 `LLM_TIMEOUT_MS` 的默认 180s（2026-11-04 实测）：默认值是给
 * 「抽题 / 挂知识点」这类短输出定的，而这里要一口气写出 40 KB 上下的自包含 HTML——
 * 首次全量跑，8 个节点里前两个都在 180s 处被掐断，报「请求超过 180000ms 没有响应」。
 * 被掐断的还不是坏输出，只是**没写完**：掐断后再重试一次仍是 180s，等于这个功能
 * 在默认配置下压根跑不起来。
 *
 * 600s 的取法：一次完整生成实测 3~6 分钟（含推理模型的思维链）。给到 10 分钟是留一倍余量，
 * 同时仍能在真挂死时（而不是真慢时）及时失败——超时是 AbortSignal，不会留下半开的连接。
 */
const GEN_TIMEOUT_MS = 600_000

/**
 * 模型替身（测试用）：注入后不真打模型。
 *
 * 名字刻意不叫 `ChatFn`：`ingest/extract.js` 已经导出了这个名字（= `typeof chatDetailed`），
 * `packages/core/src/index.ts` 把两边都 `export *` 出去，同名会在**每个**消费包上炸
 * `TS2308: has already exported a member named 'ChatFn'`（实测 apps/server 首当其冲）。
 * 这里只是 `chatDetailed` 的一个**更窄**的签名（少 timeoutMs），窄签名能接受宽实现，
 * 所以注入点不受影响。
 */
export type VizChatFn = (
  cfg: LLMConfig,
  messages: ChatMessage[],
  opts?: { maxTokens?: number; temperature?: number; timeoutMs?: number },
) => Promise<ChatResult>

export type VisualizeStatus =
  /** 判定为不值得（正常结果，不是失败） */
  | 'skipped'
  /** 已有可视化且未 force */
  | 'existing'
  /** 生成并落库成功 */
  | 'created'
  /** 判定/生成过程报错（网络、JSON 坏、审核连拒） */
  | 'failed'

export interface VisualizeOptions {
  /**
   * 覆盖模型配置。不传则走 `loadVisualizeConfig()`（`LLM_VIZ_*`）。
   *
   * 刻意**不**回退到 CHAT：CHAT 配的是「聊天/讲解答疑」，要的是快和能对话；
   * 这里要的是「一口气写出几十 KB 自包含 HTML」。两者混用会在超时上翻车——
   * 实测 CHAT 那个推理模型连 8KB HTML 都写不完（180s 掐断），
   * 而生成用的非推理模型 58s 就写出 5.3KB。
   */
  cfg?: LLMConfig
  /** 注入替身（测试） */
  chat?: VizChatFn
  /** 已有可视化时也重跑 */
  force?: boolean
  /** 生成被审核拒掉后的重试次数（默认 1；每次都会把拒绝原因回灌进提示词） */
  retries?: number
  onProgress?: (msg: string) => void
}

export interface VisualizeResult {
  knowledge_id: string
  title: string
  status: VisualizeStatus
  /** 判定结果（skipped / created / failed 时都有值，失败且判定未跑时为 null） */
  verdict: VizVerdict | null
  /** 人类可读的说明：跳过原因 / 失败原因 / 落库的尺寸 */
  detail: string
  /** 落库的可视化（created 时） */
  visual?: KnowledgeVisual
  /** 生成体积（字节） */
  bytes?: number
  /** 生成的 HTML（dry-run 用；不落库时也返回，便于人工看一眼） */
  html?: string
}

export class VisualizeService {
  private repo: KnowledgeRepository
  private knowledge: KnowledgeService
  private chatFn: VizChatFn

  constructor(db: DB, private opts: VisualizeOptions = {}) {
    this.repo = new KnowledgeRepository(db)
    this.knowledge = new KnowledgeService(db)
    this.chatFn = opts.chat ?? (chatDetailed as VizChatFn)
  }

  /** 是否已有可视化（有就默认跳过：重跑一次不该把已有的挤成两条）。 */
  private existingOf(id: string): KnowledgeVisual[] {
    return this.repo.findById(id)?.visualizations ?? []
  }

  /** 只判不做：用于「先看模型会挑出哪些」，不花生成的钱。 */
  async judge(id: string): Promise<VisualizeResult> {
    const k = this.repo.findById(id)
    if (!k) {
      return { knowledge_id: id, title: '', status: 'failed', verdict: null, detail: `知识点不存在：${id}` }
    }
    try {
      const verdict = await this.runJudge(k.title, k.content, k.knowledge_type, this.childrenTitles(id))
      return {
        knowledge_id: id,
        title: k.title,
        status: verdict.worth ? 'created' : 'skipped',
        verdict,
        detail: verdict.reason || (verdict.worth ? '值得做可视化' : '不值得做可视化'),
      }
    } catch (e) {
      return {
        knowledge_id: id,
        title: k.title,
        status: 'failed',
        verdict: null,
        detail: (e as Error).message,
      }
    }
  }

  private childrenTitles(id: string): string[] {
    return this.repo.findChildren(id).map((c) => c.title)
  }

  /**
   * 判定一次。
   *
   * 温度给 0：判定结论必须可复现，否则「同一批节点跑两遍得到两份不同的结果」会让
   * 这个功能没法用（同一份正文，第一次说不值得、第二次说值得，用户没法信任任何一次）。
   *
   * **空正文必须重试一次，且第二次要给足预算**（2026-11-04 实测）：本机 CHAT 用的是
   * 推理模型（minimax-m3.1-flash），一次判定实测 reasoning 3401 字、正文 151 字——
   * 1024 的预算在正常时候刚好够，一旦思维链长一点就全被吃光：`content` 变成空串、
   * `finish_reason` 却仍是 `stop`（不是 `length`），任何按截断判断的逻辑都看不见它。
   * 表现是整批 8 个节点里随机一个报「判定返回的不是合法 JSON：(空)」——复现时
   * 单独跑同一个节点又是好的。加一次 4096 的重试就稳了：判定正文只有 150 字上下，
   * 多花的是思维链的钱，比整批里随机掉一个节点便宜得多。
   */
  private async runJudge(
    title: string,
    content: string,
    knowledgeType: string | undefined,
    children: string[],
  ): Promise<VizVerdict> {
    const cfg = this.opts.cfg ?? loadVisualizeConfig()
    const messages: ChatMessage[] = [
      { role: 'system', content: VIZ_JUDGE_SYSTEM_PROMPT },
      { role: 'user', content: buildVizJudgePrompt({ title, content, knowledge_type: knowledgeType, children }) },
    ]
    const budgets = [JUDGE_MAX_TOKENS, JUDGE_RETRY_MAX_TOKENS]
    let last = ''
    for (let i = 0; i < budgets.length; i++) {
      const r = await withTransientRetry(() => this.chatFn(cfg, messages, { maxTokens: budgets[i], temperature: 0 }))
      last = r.content
      if (last.trim()) return parseVizVerdict(last)
      this.opts.onProgress?.(
        `${title}：判定第 ${i + 1} 次返回空正文（推理模型把 ${budgets[i]} 预算吃在思维链上了）${i + 1 < budgets.length ? '，加大预算重试' : ''}`,
      )
    }
    throw new LLMError(
      'LLM_EMPTY',
      `判定连续 ${budgets.length} 次返回空正文（预算 ${budgets.join(' → ')}；该模型是推理模型，思维链会吃预算）`,
      { provider: cfg.provider, model: cfg.model, raw: last.slice(0, 500) },
    )
  }

  /**
   * 生成一次并审核。审核不通过时返回 null 与原因——由调用方决定是否带原因重试。
   *
   * 温度这里给 0.4：判定要稳定，生成要一点变化（温度 0 时模型会反复给出同一份
   * 被拒的输出，重试变成原地踏步）。审核拒掉后重试时原因会回灌进提示词。
   */
  private async runGenerate(
    title: string,
    content: string,
    verdict: VizVerdict,
    retryReason?: string,
  ): Promise<{ artifact: VizArtifact | null; reject: string; raw: string }> {
    const cfg = this.opts.cfg ?? loadVisualizeConfig()
    const messages: ChatMessage[] = [
      { role: 'system', content: VIZ_GEN_SYSTEM_PROMPT },
      { role: 'user', content: buildVizGenPrompt({ title, content, verdict }, retryReason) },
    ]
    // timeoutMs 必须显式给：吃默认 180s 会把「正在正常写 HTML」误判成挂死（见 GEN_TIMEOUT_MS）。
    const r = await withTransientRetry(() =>
      this.chatFn(cfg, messages, { maxTokens: 16384, temperature: 0.4, timeoutMs: GEN_TIMEOUT_MS }),
    )
    // 截断必须显式拦掉，不能交给 parseVizArtifact 侥幸通过：`finish_reason=length` 时
    // 输出是**半份 HTML**——`<script>` 与 `</html>` 往往已经出现过（正好满足审核里
    // 「有交互」与「截到最后一个 </html>」两条判据），于是半截文件会被当成合格产物写进库，
    // 详情页里表现为「某个按钮点了没反应」。截断是**可重试**的失败，报出来比修好它容易。
    if (r.truncated) {
      return {
        artifact: null,
        reject: `输出被截断（finish_reason=length，max_tokens=16384 不够写完这份 HTML）`,
        raw: r.content,
      }
    }
    try {
      const artifact = parseVizArtifact(r.content, title)
      return { artifact, reject: '', raw: r.content }
    } catch (e) {
      const err = e as VizRejectError | Error
      const code = e instanceof VizRejectError ? `${e.code}：` : ''
      return { artifact: null, reject: `${code}${err.message}`, raw: r.content }
    }
  }

  /**
   * 单个知识点的完整流程：判定 → 生成 → 审核（带重试）→ 落库。
   *
   * `dryRun`：跑到生成和审核为止，不写库。用于「先看看模型会画出什么」，
   * 也用于验证脚本——它必须能在不污染库的前提下证明审核真的拦得住假可视化。
   */
  async run(id: string, dryRun = false): Promise<VisualizeResult> {
    const k = this.repo.findById(id)
    if (!k) {
      return { knowledge_id: id, title: '', status: 'failed', verdict: null, detail: `知识点不存在：${id}` }
    }
    const existing = this.existingOf(id)
    if (existing.length > 0 && !this.opts.force) {
      return {
        knowledge_id: id,
        title: k.title,
        status: 'existing',
        verdict: null,
        detail: `已有 ${existing.length} 条可视化，未指定 --force，跳过（不覆盖、不追加）`,
      }
    }

    let verdict: VizVerdict
    try {
      verdict = await this.runJudge(k.title, k.content, k.knowledge_type, this.childrenTitles(id))
    } catch (e) {
      return {
        knowledge_id: id,
        title: k.title,
        status: 'failed',
        verdict: null,
        detail: `判定失败：${(e as Error).message}`,
      }
    }

    if (!verdict.worth) {
      return {
        knowledge_id: id,
        title: k.title,
        status: 'skipped',
        verdict,
        detail: verdict.reason || '判定为不值得做可视化',
      }
    }

    const retries = Math.max(0, this.opts.retries ?? 1)
    /**
     * 每一次被拒的原因都留着，不是只留最后一次。
     *
     * 只报最后一次的后果实测过：第一次的 `VIZ_NO_INTERACTION`（假可视化，根因）会被
     * 第二次的 `VIZ_EXTERNAL_REF`（改错了地方）盖掉，报告里只剩后者，看的人会以为
     * 「模型只是不小心加了个外链」。失败详情是唯一能让人判断该改提示词还是改模型的依据，
     * 压缩成一句就等于把诊断信息丢了。
     */
    const rejects: string[] = []
    let artifact: VizArtifact | null = null
    let raw = ''
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const r = await this.runGenerate(k.title, k.content, verdict, rejects[rejects.length - 1] || undefined)
        artifact = r.artifact
        if (!artifact) rejects.push(r.reject || '审核未通过（原因缺失）')
        raw = r.raw
      } catch (e) {
        rejects.push(`生成失败：${(e as Error).message}`)
        artifact = null
      }
      if (artifact) break
      this.opts.onProgress?.(`${k.title}：第 ${attempt + 1} 次生成被拒（${rejects[rejects.length - 1]}）`)
    }

    if (!artifact) {
      return {
        knowledge_id: id,
        title: k.title,
        status: 'failed',
        verdict,
        detail: `生成未通过审核（共 ${rejects.length} 次，重试 ${retries} 次后放弃）：${rejects.join(' → ')}`,
        ...(raw ? { html: raw } : {}),
      }
    }

    const bytes = new TextEncoder().encode(artifact.html).length
    if (dryRun) {
      return {
        knowledge_id: id,
        title: k.title,
        status: 'created',
        verdict,
        detail: `dry-run：判定通过（${verdict.kind}），生成 ${(bytes / 1024).toFixed(1)} KB 未落库`,
        bytes,
        html: artifact.html,
      }
    }

    try {
      // 单条 upsert：不整组替换，别的可视化纹丝不动。
      // 走 KnowledgeService 才有归一（限条数 / 限字节）、版本历史与写后回读比对。
      this.knowledge.update(id, {
        visualization_upsert: {
          html: artifact.html,
          title: artifact.title,
          description: artifact.description,
          ...(artifact.height !== undefined ? { height: artifact.height } : {}),
        },
      })
    } catch (e) {
      return {
        knowledge_id: id,
        title: k.title,
        status: 'failed',
        verdict,
        detail: `落库失败：${(e as Error).message}`,
        bytes,
      }
    }

    const after = this.existingOf(id)
    const visual = after.length > 0 ? after[after.length - 1] : undefined
    return {
      knowledge_id: id,
      title: k.title,
      status: 'created',
      verdict,
      detail: `已落库（${verdict.kind}，${(bytes / 1024).toFixed(1)} KB，共 ${after.length} 条可视化）`,
      bytes,
      ...(visual ? { visual } : {}),
      html: artifact.html,
    }
  }

  /**
   * 批量：逐个串行跑。
   *
   * 串行而不是并发，理由与录入选路一致——上游对并发很敏感（视觉那次整段 404 就是
   * 并发打出来的），一个失败不该让整批的结果不可读；串行的进度也能实时打出来。
   */
  async runMany(ids: string[], dryRun = false): Promise<VisualizeResult[]> {
    const out: VisualizeResult[] = []
    for (let i = 0; i < ids.length; i++) {
      this.opts.onProgress?.(`[${i + 1}/${ids.length}] ${ids[i]}`)
      out.push(await this.run(ids[i]!, dryRun))
    }
    return out
  }
}

/** 结果里可直接展示给用户的短标签。 */
export function statusLabel(s: VisualizeStatus): string {
  switch (s) {
    case 'created':
      return '已生成'
    case 'skipped':
      return '跳过（不值得可视化）'
    case 'existing':
      return '已有可视化'
    case 'failed':
      return '失败'
  }
}

/** 判定/生成的 LLM 故障码，供 CLI 分类统计（与 LLMError 同口径）。 */
export function isLlmError(e: unknown): e is LLMError {
  return e instanceof LLMError
}