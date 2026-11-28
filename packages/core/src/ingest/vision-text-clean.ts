/**
 * 第二步：用 LLM 清洗**已转录的文本**（不再看图片）。
 *
 * ## 为什么分两步
 *
 * 视觉转录（第一步）的成本瓶颈在图：一次只能送一页、每页几十秒。
 * 而「页眉页脚该不该删」「这段是标题还是正文」「有没有重复输出」这类判断
 * **只需要看文本**，放在第二步做，好处是：
 *
 * - 不用重新渲染、不用送图，纯文本请求快得多
 * - 已有的视觉缓存可以直接洗，**不必重跑第一步**（用户明确要求）
 * - 换材料时清洗规则改一次就行，不用把整本书重新识别一遍
 *
 * ## 为什么页眉判断必须交给 LLM
 *
 * 页眉形态因书而异：`第2章 进程与线程 62`、`62 · 操作系统`、
 * 只有一条横线加页码、奇偶页分别放章名和书名……正则枚举不完，换一本书就失效。
 * 而且正则很容易误伤——实测把第 1 章首页的大号标题当页眉剥掉，整章标题消失。
 *
 * LLM 看得到上下文，能判断「这行是书眉还是这一章的标题」。
 *
 * ## 正则只留通用形态
 *
 * 代码里只保留 `stripRunningHeaders`，它**只删一行里除了页码什么都没有**的情况。
 * 那种东西无论什么书都不可能是正文，可以安全自动处理；
 * 任何需要理解内容的判断一律不发话，交给 LLM。
 */
import type { ChatMessage, LLMConfig } from '../llm/client.js'
import { chatDetailed } from '../llm/client.js'
import { createKeyPool } from '../llm/key-pool.js'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const TEXT_CLEAN_VERSION = 1

/**
 * 每批处理多少页 = 1。
 *
 * 实测：单页时三个模型输出都干净（页标记正确、无思维链泄漏）；
 * 一旦 2 页合批，`glm-4.1v-thinking-flash` 就开始把推理过程写进正文
 * （「这里可能我刚才分析错了」「哦，不对」），页标记也重复出现。
 *
 * 合批本来只是为了省请求，但纯文本请求本来就快（单页约 10s），
 * 省这点钱换来「整批作废退回原文」不划算。**宁可多请求，也要结果干净。**
 */
const PAGES_PER_CALL = 1

/**
 * 输出预算按**输入字符数**估算，而不是写死一个值。
 *
 * 踩过的坑：写死 `maxTokens: 8192`，3 页一起洗（约 6400 字符输入）时
 * 输出被截断，`truncated` 为真，整批被判不可用——三页全部「清洗未采用」，
 * 表面上风平浪静，实际一点没洗。
 *
 * 中文大约 1 字 ≈ 1 token，输出与输入量级相当，再留 60% 余量给 Markdown 结构调整。
 */
function budgetFor(chars: number): number {
  return Math.min(Math.max(4096, Math.ceil(chars * 1.6)), 16384)
}

export interface TextCleanOptions {
  cfg: LLMConfig
  maxTokens?: number
  timeoutMs?: number
  /** 只处理这些页（不传则全部） */
  pages?: number[]
  /** 多个 API key：每个 key 一个 worker，拿 N 倍并行度 */
  keys?: string[]
  /** 清洗结果的落盘目录（不传则不缓存） */
  cacheDir?: string
  /** 进度回调，用于命令行打印「已完成 x/y」 */
  onProgress?: (done: number, total: number) => void
}

export interface TextCleanResult {
  page: number
  markdown: string
  changed: boolean
  /** LLM 报告删掉了什么，便于抽查 */
  notes: string[]
}

const SYSTEM = `你是教材 OCR 结果的**文本清洗器**。输入是一本书已经识别好的 Markdown 文本，
你要在不改变正文内容的前提下，去掉不属于正文的东西。

## 必须做的

1. **删掉页眉、页脚、页码、水印**。
   判断依据：它出现在这一页的开头或结尾，而且是重复出现的书眉/分页标记。
   常见形态（不限于这些，请自行判断）：
   - 「第2章 进程与线程  62」
   - 「62 · 操作系统」
   - 「2027年操作系统考研复习指导」
   - 只有一条页码，或「第 62 页」「62 / 371」
   - 页眉里的书名、章名单独占一行

   ⚠️ **最容易搞错的一种：页首那一行「第N章 章名」到底是页眉还是章标题？**
   判断方法：
   - **页眉**：这一页正文讲的是这一章**中间**的内容，开头那行只是个书眉标记，
     后面紧跟着正文，中间没有任何「本章引言」「考纲内容」之类的起头。
     这种**必须删掉**——它每页都有，留着会让下游把同一章切十几遍。
   - **真章标题**：这一页是这一章的**第一页**，章名后面跟着「【考纲内容】」
     「本章导学」「1.1 ……」这类只在本章开头出现的内容，或者整页是章扉页。
     这种**必须保留**。

   拿不准时看**后面跟的是什么**：跟着正文段落 → 是页眉，删；
   跟着考纲/导学/第一个小节 → 是章标题，留。

2. **删掉模型的自我说明和思维链泄漏**。这类句子在教材里绝不可能出现：
   - 「现在检查是否符合规则：」「现在整合后的内容：」「这样处理后，符合所有规则：」
   - 「（注意表格可能需要调整换行，但尽量还原）」
   - 「不对原文是（2）加文字，所以可能直接保留编号？」
   - 「最终整理后的 Markdown 应该是这样的」
   - 「或者看用户提供的页面，顶部是"第2章 进程与线程"」
   判断标准：这句话是**在谈论怎么转录**，而不是在讲教材知识。

3. **删掉重复输出**。模型有时把同一段内容写两遍甚至三遍。
   完全相同的段落只保留一份；**若某段出现了更完整的版本，保留更完整的那份**。

## 绝对不能做的

- **不要改写、润色、纠正任何正文内容**。措辞、数字、公式、编号一律原样保留，
  哪怕你觉得原文有错（这是教材，错也要照原样）。
- **不要合并或拆分章节标题**。标题行原样保留（含井号）；正文里的「第1章」等引用不要动。
- **不要删表格、代码、公式、图注**。表格的 Markdown 结构必须原样保留。
- **不要重排顺序**。
- 不要加任何解释、前言、结语。只输出清洗后的 Markdown。

## 输出格式

逐页输出，每页开头单独一行写「<!-- page N -->」，N 必须与输入给出的页码**完全一致**。
页数不能变、顺序不能变。`

/**
 * 章标题保护：**章扉页的标题不许被当成页眉删掉**。
 *
 * 实测 p12（第 1 章扉页）被模型把「## 第1章 计算机系统概述」删了。
 * 从模型眼里看，扉页和正文页的开头几乎一样——都是「页首一行第N章 + 下面一堆文字」，
 * 它按页眉处理了。
 *
 * ## 判据不能用「整页有没有长段落」
 *
 * 第一版写的是「整页没有 >=100 字的连续段落才算扉页」，**实测失效**：
 * p12 扉页里既有 159 字的「【复习提示】本章通常以选择题的形式进行考查…」，
 * 也有 231 字的 1.1 节正文开头，被判成正文页，标题照样被删。
 *
 * 真正有区分度的是**章标题后面紧跟的是什么**：
 * - 扉页：章名后面是【考纲内容】、【复习提示】、目录式列表、或直接进入 1.1 小节
 * - 正文页：章名后面立刻是承接上一页的叙述性正文（常常句子从中间开始）
 *
 * 所以这里看**章标题之后的前几行**：出现「【…】」标记、或以 N.1 小节开头、
 * 或整页不含承接性长句 → 判为扉页，补回标题。
 */
function protectChapterTitle(cleaned: string, original: string): string {
  const titleRe = /^#{0,6}\s*(第\s*[0-9一二三四五六七八九十]+\s*章)\s*(.{0,24})$/m
  const hadTitle = titleRe.exec(original)
  if (!hadTitle) return cleaned
  // 清洗后还留着就不管
  if (titleRe.test(cleaned)) return cleaned

  const titleLine = hadTitle[0]
  const afterTitle = original.slice(original.indexOf(titleLine) + titleLine.length)

  /**
   * 扉页特征：章标题后面紧接着这些「只在本章开头出现」的东西。
   * 命中任一即认为是扉页，标题必须补回。
   */
  const isFrontMatter =
    // 【考纲内容】【复习提示】【本章导学】这类方括号小节
    /^\s*【[^】]{2,12}】/m.test(afterTitle) ||
    // 章名后面直接进入 N.1 第一个小节
    /^\s*#{0,6}\s*\d+\.1\s+\S/m.test(afterTitle) ||
    // 章名后面是（一）（二）这种要点列表
    /^\s*[（(][一二三四五六七八九十]+[）)]/m.test(afterTitle) ||
    // 章名后面紧跟「在本章中」「本章将」「学习本章」这类导语
    /^\s*(?:在本章|本章(?:将|主要|首先)|学习本章|通过本章)/m.test(afterTitle)

  if (!isFrontMatter) {
    // 不是扉页 → 章名是页眉，删得对，不补
    return cleaned
  }

  const line = titleLine.startsWith('#') ? titleLine : `## ${hadTitle[1]} ${hadTitle[2]}`.trim()
  return `${line}\n\n${cleaned}`
}

function buildUser(pages: Array<{ page: number; markdown: string }>): string {
  /**
   * 把「页首那行第N章」的判断依据**直接喂给模型**。
   *
   * 只说「删掉页眉」它判断不稳：同一行 `## 第2章 进程与线程`，
   * 在章首页要留、在正文页要删，模型凭单页看不出来。
   *
   * 但我们有额外信息可以用：**这本书的章首页是扉页**（整页只有章号+章名+
   * 考纲/导学，没有正文段落）。所以直接告诉它：「如果这一页除了章名还有大段正文，
   * 那这个章名就是页眉」。这个判据是**基于内容形态**的，不依赖书记录在哪儿。
   */
  const pagesList = pages.map((p) => p.page).join('、')
  const head = `下面是 ${pages.length} 页文本，页码依次为 ${pagesList}。

请逐页清洗，每页开头写 <!-- page N -->（N 用我给的页码，不要用文本里出现的页码）。
页数、顺序都不能变。

【重要判据】页首那一行「第N章 章名」到底是页眉还是章标题，按下面判断：
- 看这一页**有没有成段的正文**（超过 100 字的连续段落）。
  - 有 → 那行章名是**页眉**，删掉。（正文页每页都会印章名，那不是章节开始的地方）
  - 没有，整页只有章号、章名、【考纲内容】、【复习提示】这类 → 是**章扉页**，保留章标题。
- 一句话：**章名后面紧跟大段正文的是页眉，章名后面跟考纲/导学的是章标题。**

没有需要清洗的内容时原样输出即可。

`
  const body = pages
    .map((p) => `<!-- page ${p.page} -->\n${p.markdown.trim()}`)
    .join('\n\n')
  return head + body
}

/** 把 LLM 输出按页标记拆开 */
function splitPages(text: string): Map<number, string> {
  const out = new Map<number, string>()
  const marks = [...text.matchAll(/<!--\s*page\s+(\d+)\s*-->/g)]
  for (const [i, m] of marks.entries()) {
    const start = m.index! + m[0].length
    const end = marks[i + 1]?.index ?? text.length
    out.set(Number(m[1]), text.slice(start, end).trim())
  }
  return out
}

/**
 * 清洗一批文本。失败时**原样返回输入**，绝不因为清洗失败而丢内容。
 *
 * 这个取舍很重要：清洗是「做减法」，做不成最多是脏一点，还能用；
 * 但如果失败时返回空、或者返回半截，就等于把一整页内容弄丢了。
 */
/**
 * 多并发清洗。
 *
 * 每批 1 页意味着 371 次请求；串行每页约 10s，要跑一小时。
 * 而智谱的并发额度**按 key 计**（每 key 1 个在飞），所以用 key 池
 * 拿到 N 倍的并行度——和视觉转录那层是同一套机制。
 *
 * 关键：**同一个 key 内的请求必须串行**，否则会撞自己的限流（429/1302）。
 * key 池保证了这一点。
 */
const CONCURRENCY_PER_KEY = 1

/** 缓存键：页面内容 + 版本 + 模型，任一变化都会自然失效 */
function textCleanCacheKey(input: Array<{ page: number; markdown: string }>, model: string): string {
  const h = createHash('sha256')
  h.update(`v${TEXT_CLEAN_VERSION}\u0000${model}\u0000${PAGES_PER_CALL}\u0000`)
  for (const p of input) h.update(`${p.page}\u0000${p.markdown}\u0000`)
  return h.digest('hex').slice(0, 32)
}

function readTextCleanCache(cacheDir: string, key: string): Map<number, string> | null {
  try {
    const raw = readFileSync(join(cacheDir, `${key}.json`), 'utf8')
    const obj = JSON.parse(raw) as { pages: Array<[number, string]> }
    return new Map(obj.pages)
  } catch {
    return null
  }
}

function writeTextCleanCache(cacheDir: string, key: string, got: Map<number, string>): void {
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, `${key}.json`), JSON.stringify({ pages: [...got.entries()] }), 'utf8')
  } catch {
    // 缓存写失败不该影响主流程
  }
}

export async function cleanTextPages(
  pages: Array<{ page: number; markdown: string }>,
  o: TextCleanOptions,
): Promise<TextCleanResult[]> {
  const out: TextCleanResult[] = []
  const targets = pages.filter((p) => !o.pages || o.pages.includes(p.page))
  if (!targets.length) return out

  // 按批切分
  const batches: Array<Array<{ page: number; markdown: string }>> = []
  for (let i = 0; i < targets.length; i += PAGES_PER_CALL) {
    batches.push(targets.slice(i, i + PAGES_PER_CALL))
  }

  const pool = o.keys?.length ? createKeyPool(o.keys) : null
  let cursor = 0
  let done = 0

  const worker = async (apiKey?: string): Promise<void> => {
    for (;;) {
      const batch = batches[cursor++]
      if (!batch) return
      await runBatch(batch, apiKey)
    }
  }

  const runBatch = async (
    input: Array<{ page: number; markdown: string }>,
    apiKey?: string,
  ): Promise<void> => {
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: buildUser(input) },
    ]

    let result: Map<number, string> | null = null
    /**
     * 清洗结果落盘缓存。
     *
     * 不缓存的话，每次重跑都要重新洗 371 页，约 29 分钟——只要动一下下游逻辑
     * （比如剔除目录页、调整大纲规则），就得重新烧一遍钱和时间。
     *
     * 键 = 页面内容哈希 + 版本 + 模型：内容没变、规则没变、模型没变，结果就是可复现的。
     * 这三项任一变化都会自然失效，不需要手工清缓存。
     */
    const cacheKey = textCleanCacheKey(input, o.cfg.model)
    const cached = o.cacheDir ? readTextCleanCache(o.cacheDir, cacheKey) : null
    if (cached) {
      result = cached
    } else {
      try {
        const inputChars = input.reduce((s, p) => s + p.markdown.length, 0)
        const r = await chatDetailed(apiKey ? { ...o.cfg, apiKey } : o.cfg, messages, {
          maxTokens: o.maxTokens ?? budgetFor(inputChars),
          temperature: 0,
          timeoutMs: o.timeoutMs ?? 300_000,
        })
        if (!r.truncated) {
          const got = splitPages(r.content ?? '')
          // 只有「每一页都回来了」才采用；缺页说明模型合并了页，整批不可信
          if (input.every((p) => got.has(p.page))) {
            result = got
            if (o.cacheDir) writeTextCleanCache(o.cacheDir, cacheKey, got)
          }
        }
      } catch {
        result = null
      }
    }

    for (const p of input) {
      let cleaned = result?.get(p.page) ?? null
      /**
       * 太短 → 丢内容，不可用。
       * 明显变长（> 1.15）→ 模型在补写/重排，不可信。
       * 但**等于原文**是合法的：这页本来就干净，模型原样返回是正确的答案，
       * 不能当成异常（实测 p227 就因此被判不可用，其实它已经洗干净了）。
       */
      if (cleaned) {
        const ratio = cleaned.length / p.markdown.length
        if (ratio < 0.4 || ratio > 1.15) cleaned = null
      }
      // 扉页的章标题不能因为「像页眉」就被删掉
      if (cleaned) cleaned = protectChapterTitle(cleaned, p.markdown)
      out.push({
        page: p.page,
        markdown: cleaned ?? p.markdown,
        changed: Boolean(cleaned && cleaned !== p.markdown),
        notes: cleaned ? [] : ['清洗结果不可用（长度异常），保留原文本'],
      })
    }
    // 进度按「已处理页数」报，不是按批——一批可能 1 页，批数容易让人误读
    done += input.length
    o.onProgress?.(done, targets.length)
  }

  if (pool) {
    // N 个 key → N 个 worker，各自串行
    const workers = Array.from({ length: pool.size * CONCURRENCY_PER_KEY }, () =>
      pool.withKey((k) => worker(k)),
    )
    await Promise.all(workers)
  } else {
    await worker()
  }

  // 按页码排序返回，保证调用方拿到的顺序稳定
  return out.sort((a, b) => a.page - b.page)
}
