// 视觉清洗前置链路（R59）：PDF 页面图片 → **干净 Markdown** → 再导入
//
// 为什么不能直接用文本层 / OCR：
//   实测 2027 王道《操作系统》：pandas/unpdf 取出的文本把表格拆成「独占计算机」「减少了CPU的」
//   这类列碎片，页眉「第1章 计算机系统概述」和页码「5」每页重复，目录里还有 `1,1` 这种
//   小数点被认成逗号。更糟的是 pdfjs 缺 CMap 时**整本 371 页返回 0 字符**，被判成扫描件。
//   OCR 只会把错字固化。这种文本喂给抽题/知识点抽取，等于把噪声固化进知识库。
//
// 所以顺序改成：**先逐页看图清洗成一份 .md，下游只认这份 md**。
// 与 `vision-ocr.ts` 的区别：那个是「逐字转录 + 保留页眉」的 JSON 协议（给 parseFile 补页用），
// 这个是「清洗 + 重排版面」的纯 Markdown 协议（给人读、给下游导入用）。两者缓存目录隔离。
//
// 复用 vision-ocr 的渲染侧车与图片编码，不复制一遍；但提示词、缓存、输出格式全部独立。

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { chatDetailed, collectProviderKeys, loadVisionConfig, type ChatMessage, type LLMConfig } from '../llm/client.js'
import { createKeyPool } from '../llm/key-pool.js'
import { cleanTextPages } from './vision-text-clean.js'
import { withTransientRetry } from '../llm/retry.js'
import { splitMarkdownPages } from './parse.js'
import { dataUrlOf, DEFAULT_VISION_MAX_TOKENS, DEFAULT_VISION_TIMEOUT_MS, renderPages, resolveRenderPython } from './vision-ocr.js'

/**
 * 改提示词或输出约定就 +1：旧页缓存必须作废，否则「改了清洗规则却没生效」，
 * 而且没有任何报错（与 LAYOUT_VERSION / SKELETON_RULE_VERSION 同一个坑）。
 */
/**
 * 清洗产物版本。**prompt 语义变化必须 +1**，否则缓存会把旧口径的产物当成新结果返回。
 *
 * v5：标题层级规则收紧（`2.1` → `##`、`2.1.1` → `###`、题组 → `####`）。
 * v4 的产物把三级小节也写成 `##`，导致下游按二级标题切节时，
 * 答案节把后一节的答案一起吞进来（操作系统 2.1.10 吞掉整个 2.2 的答案，
 * 2.2.9 变成 16 字符的空壳，43–57 题因此全部配不上答案）。
 */
export const CLEAN_VERSION = 8

export const CLEAN_SYSTEM_PROMPT = `你是教材版面清洗器。看**页面图片**，把这一页重新排成一份可直接导入知识库的干净 Markdown。

只输出这一页的 Markdown 正文：不要 JSON、不要代码块围栏、不要解释文字、不要写「第 N 页」当标题。

铁律：
1. **内容以图片为准**，忠实还原：不解题、不补充、不润色、不改写措辞、不纠正你认为的知识点错误。
2. **删掉页眉、页脚、页码、水印**，以及每页重复出现的书眉（如「2027年操作系统考研复习指导」、
   「第1章 计算机系统概述」单独占一行）。判断依据是「位于页首/页尾且像书眉」。
   ⚠️ 但正文里**作为章节标题**出现的「第1章 …」「1.2.1 …」必须保留，并转成 ## / ### 标题。

   这一条**必须靠你判断**，程序不会再帮你兜底——页眉的写法每本书都不一样
   （有的「第2章 进程与线程 62」，有的「62 · 操作系统」，有的只有一条横线加页码，
   有的奇偶页分别放章名和书名）。请自己辨认，把**页首页尾那些不是这一页正文内容的东西**
   全部略去，只输出这一页真正的正文。
3. 合并被排版切断的硬换行：一句话被拆成几行就拼回一段；段落之间空一行。
4. 结构还原：保留原文的标题文字和编号，用井号标记标题行。**层级不必精确**——
   下游不依赖井号深度，而是按编号（2.1 / 2.1.1）自行判断层级。
   你只要做到：标题是独立一行、以井号开头、编号与原文一致。

   ⚠️ 但有一件事必须做对：**不要把正文错认成标题，也不要把标题并进正文段落**。
   常见的误判是形如「2. 程序段」的**枚举列表项**（与上下文的 1. / 2. / 3. 并列、
   句号后内容短）——它不是标题，按普通段落处理。
5. **表格一律排成 Markdown 表格**（按图里的行列对齐），不要把单元格拆成散行。
   教材给了编号的（含「图 3.28」这种**表格式编号图**：帧格式、字段布局、编码表、对比表）
   在表格前单独一行写 \`**表 3.2 标题**\` / \`**图 3.28 标题**\` 保住编号，
   但**不要**写 ⟦图⟧、不要写 bbox、不要留图。
   **帧格式 / 报文格式**（HDLC、以太网 MAC、802.11、802.1Q、PPP、IP 首部这类「字段＋字节数」图）
   即使教材编号成「图 x.y」也一律排成表格（字段一行、长度一行），不要留图。
6. 数学公式用 LaTeX：行内 $...$，独立成行用 $$...$$；上下标、分式、希腊字母按图还原。
   竖式 / 长除法 / 进制运算这类靠空格对齐的，用 $$\begin{array}{...}…\end{array}$$ 还原，也不算图。
7. 题号与选项原样保留：\`01.\`、\`A.\`、\`(1)\` 不要改写成别的编号，也不要把选项并进题干。
8. 图：**只有 Markdown 表达不出来的内容才留图**——网络拓扑、状态转换、时序/交互、流程、
   层次框图、坐标曲线、界面或设备照片、靠箭头和连线表达关系的示意。
   在它出现的位置写一行 \`⟦图N：画面内容与可读标注⟧\`，不要写「如图所示」这类空话；
   图里读不出的信息不要补。
   **紧接着下一行**写 \`<!-- fig:N|bbox=x1,y1,x2,y2 -->\`（N 与上一行图注编号一致）：
   四个数用 0–1000 归一化整数，页面左上角是 (0,0)、右下角是 (1000,1000)，
   恰好框住整张图（含图内标注与图注），不要夹带上下正文。
   帧格式、字段布局、位域展开、表格、公式、竖式一律不算图；图注只写一次，别在图前后各写一遍。
   这一页没有图就两行都不写；一页多图按出现顺序各写一组。
9. 看不清的字写成 ⟦?⟧，不要猜、不要用「应该是」补全。
10. 填空横线保留为 ______。
11. **删掉页眉页脚**：书眉（页顶/页脚里重复出现的章名，如「第2章 进程与线程」）
    和孤立的印刷页码（整行只有 1~3 位数字）都不是正文，**不要写进结果**。
    它们每页都出现、且位置固定在页面上下边缘，认它们不难——但**必须删掉**：
    留着会让大纲里凭空多出几十个假「第N章」条目，还会把页码当成题号。

关于附带的文本层（如果有）：它可能有错字、乱码、表格碎片，**只用来确认阅读顺序**，
一切内容以图片为准；文本层里没有的字不要凭空写上去，文本层里的错字也不要跟着错。`

export interface CleanPageResult {
  markdown: string
  warnings: string[]
  ms: number
}

/** 大纲里的一条：章节号 + 标题 + 所在页码 */
export interface OutlineEntry {
  /** 1=章 2=两级小节 3=三级小节 4=题组标题 */
  level: number
  /** 编号，如 `2.1` / `2.1.1` / `第2章` / `一` */
  label: string
  title: string
  page: number
}

/**
 * 剥掉**纯页码**这类页眉页脚残渣（通用兜底）。
 *
 * ## 分工：形态判断归 LLM，这里只管通用残渣
 *
 * 页眉的形态**因书而异**——有的写「第2章 进程与线程 62」，有的写「62 · 操作系统」，
 * 有的干脆只有一条横线上的页码，还有的把章名和书名交替放在奇偶页。
 * 用正则去枚举这些形态是徒劳的：**换一本材料就失效**，而且误伤风险极高
 * （实测把第 1 章首页的大号标题当页眉剥掉，整章标题消失）。
 *
 * 所以**页眉页脚的语义判断交给 LLM**——`CLEAN_SYSTEM_PROMPT` 规则 2 已经明确要求
 * 「删掉页眉、页脚、页码、水印…判断依据是位于页首/页尾且像书眉」，
 * 并且专门提醒「正文里作为章节标题出现的『第1章 …』必须保留」。
 * 现在的视觉模型（GLM-4.1V）能力足够按语义判断，比正则可靠得多。
 *
 * 这里只保留**与书无关的通用形态**：一行里除了页码什么都没有。这种东西
 * 无论什么书、什么排版，都不可能是正文；而任何需要「理解内容」的判断一律不做。
 *
 * ## 只在页首/页尾找
 *
 * 纯页码只可能出现在页边。**绝不做全局替换**——正文里出现「52」是在讲第 52 页的
 * 内容、或者是个数字题的答案，全局删会把正文挖出洞。
 */
export function stripRunningHeaders(markdown: string): string {
  const lines = markdown.split('\n')

  /**
   * 只认「这一行是个孤立页码」。
   *
   * 覆盖各种装饰：`62`、`· 62 ·`、`- 62 -`、`— 62 —`、`第 62 页`、`P62`、`62 / 371`。
   * 这些都是**纯粹的分页标记**，不含任何书籍内容，任何材料里都不会是正文。
   *
   * 注意：**空行返回 false**。上一版让它返回 true（想顺带跳过排版空行），
   * 循环一路吃进正文，把第 1 章首页从 3420 字符削到 771（丢 78%）。
   */
  const isBarePageNumber = (raw: string): boolean => {
    const s = raw.trim()
    if (!s) return false
    // 带装饰的孤立页码
    if (/^[·\-—–·•*\s]*\d{1,4}[·\-—–·•*\s]*$/.test(s)) return true
    if (/^第\s*\d{1,4}\s*页$/.test(s)) return true
    if (/^[Pp]\.?\s*\d{1,4}$/.test(s)) return true
    // 「62 / 371」「62-371」这种页码/总页数
    if (/^\d{1,4}\s*[/／]\s*\d{1,4}$/.test(s)) return true
    return false
  }

  // 页首最多剥 3 行
  let start = 0
  while (start < lines.length && start < 3 && isBarePageNumber(lines[start]!)) start++
  // 页尾最多剥 3 行
  let end = lines.length
  while (end > start && lines.length - end < 3 && isBarePageNumber(lines[end - 1]!)) end--

  if (start === 0 && end === lines.length) return markdown
  return lines
    .slice(start, end)
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
}

/**
 * 判断一页是不是**目录页**。
 *
 * ## 为什么不能靠引导点线
 *
 * 最初用「连续 `·` 连成 3 个以上」识别目录，抓到了 p7。但同一本书的 p9
 * 整页也是目录，排版却**没有点线**——只有堆叠的章节标题。
 * 结果 p9 被当成正文，它那一屏章节列表全部进了大纲，
 * 于是 3.1、3.2、第4章、4.1…… 几十条小节的页码全标成了 9，
 * 而它们真实所在是 p188 之后。**分节边界因此整体错位。**
 *
 * ## 判据：整页几乎都是标题行
 *
 * 目录页的形态很固定：标题行占绝大多数，且**几乎没有长正文段落**。
 * 正文页正好相反——标题只是少数，主体是成段的文字。
 *
 * 用两个比例一起判，避免误杀「本节小结」那种列表式页面：
 *   - 标题行占比 >= 60%
 *   - 没有任何 >= 60 字的正文段落
 */
export function looksLikeTocPage(markdown: string): boolean {
  const lines = markdown.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length < 6) return false

  let headingish = 0
  let proseParas = 0

  for (const line of lines) {
    const noHash = line.replace(/^#{1,6}\s*/, '').trim()
    // 形如 `3.1 xxx` / `3.1.1 xxx` / `第N章 xxx` / `一、xxx` 都算标题样
    const isHeading =
      /^\d+(?:\.\d+)+\s*\S/.test(noHash) ||
      /^第\s*[0-9一二三四五六七八九十]+\s*[章节]\s*\S/.test(noHash) ||
      /^[一二三四五六七八九十]+\s*[、.]\s*\S/.test(noHash) ||
      /^#{1,6}\s/.test(line)
    // 目录条目常带页码尾巴（`…… 7` / `···· 7` / ` 7`）
    const hasTailPageNo = /\s\d{1,4}$/.test(noHash.replace(/[·.…\s]+$/, ''))
    if (isHeading || hasTailPageNo) headingish++
  }

  // 长正文段落数（>= 60 字且不以编号开头）
  for (const line of lines) {
    const noHash = line.replace(/^#{1,6}\s*/, '').trim()
    if (noHash.length >= 60 && !/^\d+(?:\.\d+)+\s/.test(noHash)) proseParas++
  }

  const ratio = headingish / lines.length
  return ratio >= 0.6 && proseParas === 0
}

/**
 * 从一页的清洗正文里抽出**大纲条目**。
 *
 * ## 为什么提取环节要同时产出大纲
 *
 * 分节如果用正文里的「行首井号 + 编号」现场推，会遇到两个问题：
 * 1. 正文里很多行看着像标题（题目 `01.`、`A.`、枚举 `1. / 2.`），要一直维护排除规则；
 * 2. 标题被错并进段落时，正文完全看不出来，分节就少了一节（操作系统 2.2 就是这么丢的）。
 *
 * 把大纲单独列出来，等于让模型明确回答一次「这一页出现了哪些节」，
 * 下游照这份清单切分即可；正文只负责提供内容，两者互不牵制。
 * 即使正文把某个标题写坏了，只要大纲里有这一条，分节边界仍然在。
 *
 * 只认「编号 + 标题文字」这种形状的条目：`2.1`、`2.1.1`、`第2章`、
 * 以及 `一、单项选择题` 这类题组标题。其余（题目编号、选项、枚举）一律不算。
 */
export function extractOutlineEntries(markdown: string, page: number): OutlineEntry[] {
  const out: OutlineEntry[] = []
  for (const raw of markdown.split('\n')) {
    const line = raw.trim()
    if (!line) continue

    /**
     * 只认三类真实编号，其余一概不算标题。
     *
     * 反面样例（这些**不能**进大纲，否则分节会凭空多出边界）：
     *   `### 2．读者-写者问题`    ← 「1. 2. 3.」枚举，被模型写成了三级标题
     *   `#### 1．生产者-消费者问题` ← 同上，四级
     *   `01. 中级调度的目的是（ ）` ← 题目编号
     *   `A. 提高 CPU 的效率`        ← 选项
     *
     * 判据是**编号必须带点分层**（`2.1` / `2.1.1`）或是章/题组标记；
     * 单个数字 + 顿号/句点一律视为枚举。这条规则比「看有没有井号」可靠得多——
     * 井号是模型随手给的，编号形状才是书里的真实结构。
     */
    let label = ''
    let title = ''
    let level = 2

    /**
     * 目录行不是章节标题，必须排除。
     *
     * 书的目录页长这样：`2.1 进程与线程············7`
     * 它带编号、看着和标题一模一样，但那是**目录条目**，不是正文里的节标题。
     * 收进大纲的后果是所有条目都指向目录所在的页码（实测整份大纲的 page 全是 7）。
     *
     * 判据用引导点线（`·` `⋯` `…` 连成 3 个以上）——这是目录特有的排版特征，
     * 正文标题不会带。OCR 里也可能写成 `....`，一并算。
     */
    if (/[·⋯…]{3,}|\.{4,}/.test(line)) continue

    // 章号可能是阿拉伯数字也可能是中文数字：书里常见「第2章」「第三章」两种混用
    const ch = /^#{0,6}\s*(第\s*[0-9一二三四五六七八九十百]+\s*章)\s*(.*)$/.exec(line)
    const sec = /^#{0,6}\s*(\d+(?:\.\d+)+)\s*(.*)$/.exec(line)
    const grp = /^#{0,6}\s*([一二三四五六七八九十]+)\s*[、.]\s*(.*)$/.exec(line)

    if (ch) {
      label = ch[1]!.replace(/\s+/g, '')
      title = (ch[2] ?? '').trim()
      /**
       * 章名与章标题**可能分两行**，这是教材的常见排版。
       *
       * 实测第 1 章首页：
       * ```
       * 第 1 章
       * 计算机系统概述
       * ```
       * 只认同行的话，第 1 章的标题就抽不出来（大纲里整章缺失）。
       * 所以「章号独占一行」时，往下看一行取标题。
       */
      if (!title) {
        const rest = markdown.split('\n').map((x) => x.trim())
        // 注意要**跳过空行**：Markdown 里标题和正文之间一定有空的间隔行，
        // 直接取下一行只会拿到 ''（实测踩过，导致第 1 章整章缺失）
        const idx = rest.indexOf(line)
        let nextClean = ''
        for (let k = idx + 1; idx >= 0 && k < rest.length && k <= idx + 3; k++) {
          const cand = (rest[k] ?? '').replace(/^#{1,6}\s*/, '').trim()
          if (cand) {
            nextClean = cand
            break
          }
        }
        // 下一行得像标题：短、无标点、不以编号开头（否则是正文）
        if (
          nextClean &&
          nextClean.length <= 24 &&
          !/[，。；、]/.test(nextClean) &&
          !/^\d+(?:\.\d+)+\s/.test(nextClean) &&
          !/^[【（(]/.test(nextClean) // 「【考纲内容】」这类不是标题
        ) {
          title = nextClean
        }
      }
      /**
       * 章标题必须**独立成行**，且后面不能跟着叙述性文字。
       *
       * 事故：前言页里有一句「…第 3 章内存管理、第 4 章文件管理…」，
       * 被当成章标题收进大纲，于是大纲里第 3 章标成了前言页的页码（实际在 p188）。
       *
       * 判据：真章标题长度有限；正文引用会带逗号、顿号、句号或长长的说明。
       */
      if (!title || title.length > 24 || /[，。；、]/.test(title)) continue
      level = 1
    } else if (sec) {
      label = sec[1]!
      title = (sec[2] ?? '').trim()
      // 编号点数 + 1 就是层级：`2.1` → 2 级，`2.1.1` → 3 级。
      // 不能数井号——实测同一份产物里 `2.3.5` 被写成 `###`、`2.3.6` 被写成 `##`，
      // 井号是模型随手给的，编号才是书里的真实结构。
      const dots = (label.match(/\./g) ?? []).length
      level = dots + 1
    } else if (grp) {
      // 题组标题：`一、单项选择题`。要求后面有实际标题文字，
      // 避免把正文里的「二、三、」枚举收进来。
      const rest = (grp[2] ?? '').trim()
      if (!rest || rest.length < 2) continue
      label = grp[1]!
      title = rest
      level = 4
    } else {
      continue
    }

    // 标题文字为空说明只有编号没有名字（多为枚举残留），不要
    if (!title) continue
    // 标题过长通常是被并进段落的正文，不是标题
    if (title.length > 60) continue
    out.push({ level, label, title, page })
  }
  return out
}

export type CleanPageFn = (
  imagePath: string,
  page: number,
  opts: {
    native?: string
    maxTokens?: number
    timeoutMs?: number
    reasoningEffort?: 'low' | 'default'
    /** 本轮使用的 API key（多 key 轮转时由 key 池分配） */
    apiKey?: string
  },
) => Promise<CleanPageResult>

export interface RenderOverride {
  engine: string
  pages: Array<{ page: number; path: string; error?: string }>
  ms: number
}

export interface CleanOptions {
  /** 只清洗这些页（1-based）。省略 = 全部 */
  pages?: number[]
  /** 渲染 dpi，默认 200 */
  dpi?: number
  /** 页级缓存目录。省略按文件 hash 自动分目录 */
  cacheDir?: string
  cfg?: LLMConfig
  /** 并发页数，默认 2（视觉端点限流） */
  concurrency?: number
  /**
   * 每次调用转录几页，默认 1（旧行为）。
   *
   * 实测（2026-11-20，操作系统 371 页扫描书，每档 4 次）：
   *   1 图  4/4 成功  120s/页
   *   2 图  4/4 成功   75s/页   ← 最优，快 1.6 倍且不掉成功率
   *   3 图  1/4 成功   50s/页   失败的 3 次全部 504 且拖满 304s 才返回
   *   4 图  1/4 成功   39s/页   同上
   *   5 图  0/4
   *
   * 3 图以上不是「慢」而是**服务端处理超时**：504 每次要等 304s，
   * 75% 失败率配上这个重试代价，实际吞吐反而低于单图。所以默认停在 2。
   */
  batchSize?: number
  /**
   * 显式指定多个 API key（不传则按 provider 从环境变量收集）。
   *
   * 智谱的并发额度按 key 计，每个 key 实测只能同时处理 1 个请求，
   * 所以「N 个 key = N 并发」是唯一有效的加速手段。
   */
  apiKeys?: string[]
  force?: boolean
  python?: string
  timeoutMs?: number
  maxTokens?: number
  /**
   * 思维链档位。`low` 会把 `reasoning_effort:"low"` 透传给上游：
   * 实测 `glm-5.3-flash` 在视觉任务上默认档常把整段预算烧进 reasoning（单页 209s），
   * low 档能压到几十秒。默认 `'default'` = 不发这个参数，旧行为完全不变。
   * **effort 参与页缓存 key**：否则先跑 low 再跑默认档，会命中 low 的结果，
   * 「换档却没生效」和昨天「调大预算却命中截断输出」是同一个坑。
   */
  reasoningEffort?: 'low' | 'default'
  /** 默认 false：用户明确说过文本层脏，不要把它喂给模型污染输出 */
  withNativeText?: boolean
  /**
   * 是否启用「第二步：LLM 文本清洗」（页眉页脚、思维链泄漏、重复输出）。
   * 默认启用。设为 false 只做视觉转录，不做文本语义清洗（测试或排障时用）。
   */
  textClean?: boolean
  textCleanMaxTokens?: number
  textCleanTimeoutMs?: number
  nativeText?: (page: number) => string | undefined
  /** 测试注入：替换单页清洗 */
  cleanPage?: CleanPageFn
  /**
   * 逐页进度回调。77 页的清洗要跑几十分钟，没有逐页输出就只能对着空白终端猜
   * 「是卡住了还是在跑」；超时页也要当场点名，否则等全本结束才发现漏页。
   */
  onProgress?: (info: {
    page: number
    done: number
    total: number
    ok: boolean
    ms: number
    cached?: boolean
    error?: string
  }) => void
  /** 测试注入：替换渲染侧车 */
  renderOverride?: RenderOverride
  /**
   * 只重洗几页时，把**没有重洗的页**从这份既有产物里原样搬过来。
   *
   * 不加这个：`--pages 110` 产出的 md 只有第 110 页，直接拿去覆盖整章就是
   * 「77 页变 1 页」——而且看起来一切正常（没有失败、没有警告）。
   * 要求文件带 `<!-- page N -->` 标记，否则拒绝执行（无标记时所有内容会被当成第 1 页）。
   */
  mergeInto?: string
  /**
   * 开启 B 方案：按模型给的 bbox 从渲染 PNG 裁出插图，并把 `![图注](url)` 插回 md。
   * 省略时只保留 `<!-- fig:…|bbox=… -->` 标记、不裁图，旧行为不变。
   */
  figures?: {
    assetsDir: string
    urlPrefix?: string
    python?: string
  }
}

export interface CleanPageOut {
  page: number
  markdown?: string
  failed?: string
  warnings?: string[]
  cached?: boolean
  /** 本次没重洗、从 `mergeInto` 的旧产物里原样搬过来的（和缓存命中是两件事） */
  reused?: boolean
}

export interface CleanResult {
  /** 带 <!-- page N --> 标记的完整 Markdown，可直接落盘 */
  markdown: string
  /**
   * 大纲目录：把每页抽出的章节/小节标题汇总成一份清单，逐条带页码。
   *
   * 与 `markdown` 是**同一份提取产物的两个视图**，不是两次调用：
   * 正文供取原文，大纲供定边界。这样分节不必再从正文里猜哪些行是标题。
   */
  outline: OutlineEntry[]
  pages: CleanPageOut[]
  failed_pages: number
  cached_pages: number
  llm_calls: number
  ms: number
  model: string
  dpi: number
  file_hash: string
  /** B 方案裁出的插图数（没开 opts.figures 时为 0） */
  figures_cropped: number
  /** bbox 非法 / 侧车失败 / 渲染图缺失，都要看得见 */
  figure_problems: string[]
  /** 只重洗部分页时，从 `mergeInto` 旧产物里搬过来的页数 */
  reused_pages: number
  /** 合并旧产物时发现的不一致（少页 / 没有 page 标记），别静默 */
  merge_warnings: string[]
}

/** 剥掉模型偶尔加的 ```markdown 围栏；JSON 兜底（模型没听懂时）取 text/markdown 字段。 */
/**
 * 模型「自述」污染的清洗器。
 *
 * ## 为什么需要它
 *
 * 提示词里写「看不清的字写成 ⟦?⟧」「页眉页脚删掉」这类规则后，模型会**逐条作答并写进正文**：
 *
 * ```
 * 看不清的字？这页没有。
 * 按原图写。另外页码"78"和书名要删掉，因为属于页眉。然后检查是否有图，这页没有图…
 * （注：因示例中未出现图、表格、公式等特殊元素，仅按目录文本还原…）
 * ```
 *
 * 实测 358 页里出现 **70 处**这种污染。它不会报错、不会缺页，只是让知识库里多出一些
 * 莫名其妙的自言自语——比缺页更难发现，因为长度看起来正常。
 *
 * ## 判据为什么是这些词
 *
 * 全部取自实测样本。共同点是**它们在描述「我做了什么」，而不是书里的内容**：
 * 提到「按原图」「页眉已删」「看不清的字」的句子，教材正文里不会出现。
 *
 * 保守起见只删**整行**，且要求该行足够短（< 200 字）——
 * 万一某句真的属于正文，长段落不会被误伤。
 */
const SELF_TALK_PATTERNS: RegExp[] = [
  // 「（注：…）」整行。但排除「注：本节的习题答案见附录」这类**真的书注**：
  // 判据是注里必须带「我做了什么」的词（按图/规则/图片/还原），否则当正文留着。
  /^\s*[（(]?\s*注\s*[:：].*(?:按图片|按规则|原图|原图片|图片中|还原|示例|未出现图|仅按)/,
  /^\s*看不清的字.*$/, // 看不清的字？这页没有。
  /^\s*按原图.*$/, // 按原图写。另外页码…
  /^\s*.*(?:页眉|页脚|书眉).*(?:已|要|需要)?(?:删除|删掉|去掉).*$/,
  /^\s*.*未出现图.*$/,
  /^\s*.*因示例.*$/,
  // 「保持章节编号」单独出现时可能是正文，必须带"还原/对应关系"这类加工语境才删
  /^\s*.*保持(?:章节|原文)?编号.*(?:对应|还原|转换).*$/,
  /^\s*.*按规则(?:不处理|只输出|处理).*$/,
  /^\s*.*已按图片.*(?:还原|整理|处理).*$/,
  /^\s*.*调整后(?:输出|如下).*$/,
  // 模型的自我核对独白：「现在检查是否还有…」「等等，可能需要…」「最终结果如下」
  /^\s*(?:等等|现在检查|再检查|然后检查|检查后发现|最终结果如下).{0,200}$/,
  /^\s*[-*]\s*(?:没有|已)?(?:删除|处理)了?(?:页眉|页脚|书眉|页码).*$/,
  // 对排版处理的自我说明。实测 p50：
  // 「（注意表格可能需要调整换行，但尽量还原）」「然后接下来的说明文字：」「接下来的一段：」
  // 这类句子是模型在给自己下指令，教材里不会有。
  /^\s*[（(]?\s*注意.{0,60}(?:还原|调整|换行|排版|格式).{0,40}[）)]?\s*$/,
  /^\s*(?:然后)?接下来(?:的)?(?:说明文字|一段|内容)[：:]\s*$/,
  /^\s*以下是.{0,20}(?:转录|整理|还原).{0,20}[：:]\s*$/,
  /**
   * 思维链泄漏：模型把「我该怎么写」的推理过程也输出了。
   *
   * 实测 p50 末尾残留：
   *   「或者看用户提供的页面，顶部是"第2章 进程与线程" 然后是正文，所以可以保留这个标题作为开头…」
   *   「最终整理后的Markdown应该是这样的，确保所有内容忠实于图片，没有添加额外内容，也没有遗漏。」
   * 这些句子在教材里绝不可能出现，且会严重污染下游切题。
   */
  /^\s*.*(?:所以可以|那么可以|因此可以)(?:保留|认为|判断|处理).*$/,
  /^\s*最终(?:整理|输出|结果|转录)?(?:后)?的?\s*(?:Markdown|md|内容)\s*(?:应该|是).{0,40}$/,
  /^\s*.*确保所有内容(?:忠实|完整|准确).*$/,
  /^\s*.*没有(?:添加|遗漏)额外内容.*$/,
  /^\s*或者看.{0,40}(?:页面|图片|原文).*$/,
  /**
   * 模型「多遍重写」时留下的过程性独白。
   *
   * 实测 p52 一页被写了**三遍**，每遍前面挂着这类句子：
   *   「现在检查是否符合规则：- 删掉了页眉（（第2章 进程与线程）、页码41；…」
   *   「现在整合后的内容：」「现在把所有内容按顺序排列：」「这样处理后，符合所有规则：…」
   * 它们把重复的正文粘成不同的段落，导致去重按整段比较时对不上，只能删掉很少一部分。
   *
   * 先把这些独白剥掉，重复段落才会重新变成"完全相同"，去重才能真正生效。
   */
  /^\s*现在(?:检查|整合|把|按|开始|确认|输出|整理).{0,200}$/,
  /^\s*这样(?:处理|整理|输出|调整)(?:后)?.{0,120}$/,
  /^\s*首先[，,].{0,120}(?:图|内容|正文|原文).{0,80}$/,
  /^\s*(?:然后|接着|最后)?(?:把|将)(?:所有)?内容(?:按顺序)?(?:排列|整合|输出|整理).{0,60}$/,
  /^\s*[-*]\s*(?:删掉|删除|去掉)了?(?:页眉|页脚|书眉|页码).{0,120}$/,
  /**
   * 「收尾自查」式独白，且**常常粘在正文段落开头**。
   *
   * 实测 p89 的一段开头是：
   *   「最后确认没有页眉页脚，没有多余的文字，符合所有铁律。队列，以实现负载平衡。② 拉迁移…」
   * 模型把自我检查的结果写进了正文句首，后面紧接着真正的正文。
   *
   * 这类不能用 `^...$` 整行匹配（它后面粘着正文），所以要能**从行首剥掉这一段**，
   * 而不是丢掉整行。见 `stripSelfTalk` 里的 split 处理。
   */
  /^\s*(?:最后)?(?:确认|检查)(?:没有|过).{0,60}(?:页眉|页脚|多余|铁律|规则|符合).{0,40}[。．.，,]?\s*/,
  /^\s*(?:最后)?确认.{0,40}(?:符合|没有).{0,40}(?:铁律|规则|要求)[。．.，,]?\s*/,
  // 第二段起没有了「确认/检查」的引导词，只剩结论句。实测 p89：
  // 「没有多余的文字，符合所有铁律。队列，以实现负载平衡。…」← 后面是正文
  /^\s*没有(?:多余的文字|页眉|页脚|遗漏|错误).{0,40}(?:铁律|规则|要求|符合).{0,20}[。．.，,]?\s*/,
  // 逐句核对式独白：「现在再仔细核对原文内容，确保没有遗漏或错误：」
  /^\s*(?:现在)?(?:再|重新)?(?:仔细)?(?:核对|检查|确认)原文.{0,40}[：:。．.]?\s*$/,
  // 转述原文：「原文第一段：“…”」「第二段是…」——这是模型在复述，不是正文
  /^\s*原文第[一二三四五六七八九十\d]+段[：:].{0,200}$/,
  /^\s*然后(?:章节)?标题.{0,60}(?:正确|无误|保留|不变).{0,30}[。．.]?\s*$/,
  /^\s*然后(?:习题部分)?的?题号.{0,60}(?:保留|正确).{0,30}[。．.]?\s*$/,
]

export function stripSelfTalk(markdown: string): { text: string; removed: string[] } {
  const removed: string[] = []
  const kept: string[] = []

  /**
   * 有些独白**粘在正文句首**，不能整行丢掉。
   *
   * 实测 p89：「最后确认没有页眉页脚，没有多余的文字，符合所有铁律。队列，以实现负载平衡。② 拉迁移…」
   * 前半句是自查独白，后半句（「队列，以实现负载平衡」）是真正的正文。
   * 整行删会把正文一起丢掉；正确做法是**只剥掉前缀那一小段**。
   *
   * 只在行首、且以句号/逗号收尾时才剥，避免误伤正文里正常出现的「确认」等词。
   */
  const PREFIX_NOISE =
    /^\s*[（(]?\s*(?:最后|再次)?(?:确认|检查)(?:了|过)?(?:没有|后发现|发现)?.{0,60}?(?:页眉|页脚|书眉|页码|多余的文字|铁律|所有规则|所有要求).{0,30}?[。．.，,]\s*/

  for (const line of markdown.split('\n')) {
    let work = line
    // 先剥行首粘着的自查独白（可能不止一段，最多剥 3 次防死循环）
    for (let k = 0; k < 3; k++) {
      const m = PREFIX_NOISE.exec(work)
      if (!m || m[0].trim().length < 6) break
      removed.push(m[0].trim())
      work = work.slice(m[0].length)
      if (!work.trim()) break
    }

    const t = work.trim()
    const hit =
      t.length > 0 &&
      t.length < 200 &&
      SELF_TALK_PATTERNS.some((re) => re.test(t)) &&
      // 别把正常的表格行/标题行误删
      !/^\|/.test(t) &&
      !/^#{1,6}\s/.test(t)
    if (hit) removed.push(t)
    else kept.push(work)
  }
  // 整段被删空的行收紧一下，避免留下连续空行
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removed }
}

/**
 * 去掉同一页里**整段重复**的内容。
 *
 * ## 为什么需要
 *
 * GLM-4.1V-Thinking-Flash 有一个稳定的坏毛病：把同一段正文输出两遍。
 * 实测全书 358 页里有 **49 页**出现这种情况，最严重的 p235 重复了 3705 字符
 * （占该页三分之一）。整本书平均「缓存字符数 / PDF 原文长度」达到 159%，
 * 就是这个原因——不是转录得详细，是抄了两遍。
 *
 * ## 危害不只是浪费字符
 *
 * 下游按段落切题，同一段出现两次 → **同一道题被切出两道**。
 * 这种重复在入库时才暴露，而且是「内容哈希不同」的重复，去重逻辑抓不到。
 *
 * ## 判定口径
 *
 * 只删**完全相同的段落**（归一化空白后相等），且长度 >= 40 字符才考虑。
 * 短段落（选项 A/B/C/D、公式、小标题）即使字面相同也**保留**——
 * 一段里连着四个 `-` 或者两行 `A.` 是正常的，删了会毁内容。
 *
 * 保留第一次出现的位置，不是「保留最长的一次」：模型通常先写对、后写重，
 * 而且保序能让页面结构和原书一致。
 */
export function dedupeParagraphs(markdown: string): { text: string; removedChars: number; removedBlocks: number } {
  const paras = markdown.split(/\n{2,}/)
  if (paras.length < 3) return { text: markdown, removedChars: 0, removedBlocks: 0 }

  const seen = new Set<string>()
  const kept: string[] = []
  let removedChars = 0
  let removedBlocks = 0

  /**
   * 模型会把同一页写两遍，且**第一遍通常是草稿**。
   *
   * 实测 p50：先写一遍带自我说明的草稿（「注意表格可能需要调整换行」），
   * 再完整重写一遍。第一遍正文段落被截短（`进程标识信息。用于唯一标识…` 后面就断了），
   * 第二遍才是完整的。
   *
   * 所以不能「保留第一次出现」——那样删掉的是完整版，留下的是残稿。
   * 正确做法：**同一 key 出现多次时，保留**最后一份**。
   * 模型的重写总在草稿之后，最后一份才是它自己认可的终稿。
   *
   * 保留原位置（不挪动到末尾），只是把该位置的文本换成更完整的那份，
   * 以免破坏「标题在前、正文在后」的页面结构。
   */
  const lastIndexOf = new Map<string, number>()

  for (const p of paras) {
    const first = p.trimStart()
    if (/^(\||```|>|\$\$|─|┌|├|└)/.test(first)) {
      kept.push(p)
      continue
    }
    const key = p.replace(/\s+/g, '')
    /**
     * 长度阈值看**原始段落**，不是去空白后的 key。
     *
     * 踩过：用 key.length 判 40，中文段落去掉空格后常常刚好掉到 39，
     * 于是长段被判成「短段落」跳过判重，两遍重写的内容都留在产物里。
     */
    if (p.trim().length < 40 || key.length < 30) {
      kept.push(p)
      continue
    }
    if (seen.has(key)) {
      // 已出现过：用这一份（更晚、通常是终稿）覆盖先前那一份，并丢弃当前重复
      const at = lastIndexOf.get(key)
      if (at !== undefined) {
        removedChars += kept[at]!.length + p.length
        removedBlocks++
        kept[at] = p
      }
      continue
    }
    seen.add(key)
    lastIndexOf.set(key, kept.length)
    kept.push(p)
  }

  if (!removedBlocks) {
    // 没有完全相同的段落，但可能存在「一段套着另一段」的重复
    const nested = stripNestedDuplicates(kept)
    if (nested.removed) {
      return { text: nested.kept.join('\n\n'), removedChars: nested.chars, removedBlocks: nested.removed }
    }
    return { text: markdown, removedChars: 0, removedBlocks: 0 }
  }
  // 先做完全重复的清理，再处理嵌套重复
  const nested = stripNestedDuplicates(kept)
  return {
    text: nested.kept.join('\n\n'),
    removedChars: removedChars + nested.chars,
    removedBlocks: removedBlocks + nested.removed,
  }
}

/**
 * 去掉**嵌套重复**：一段的末尾（或开头）完整包含另一段。
 *
 * ## 为什么需要
 *
 * 模型的重复方式不总是「两段并排」，常见的是「在上一段末尾又抄了一遍下一段」。
 * 实测 p89：段[0] 是正文，段[1] 是 `## 2.2.7 …` 小节，而段[0] 的**尾部**把段[1]
 * 又完整写了一遍。
 *
 * 按「整段是否相等」判重抓不到这种——两段的开头根本不同。
 * 结果就是同一节在产物里出现两次，`2.2.8` 数出 2 个，下游会切出两套一模一样的题。
 *
 * ## 判定
 *
 * 对每个较长的段，检查是否有**其他段完整出现在它内部**。
 * 命中就把它内部那份删掉（保留独立的那一段），而不是删整段。
 *
 * 只处理长度 >= 200 的段落：太短的（选项、公式、单行标题）套在长段里是正常的，
 * 删了会把正文挖出洞。
 */
function stripNestedDuplicates(paras: string[]): {
  kept: string[]
  chars: number
  removed: number
} {
  const MIN_LEN = 200
  let chars = 0
  let removed = 0
  const out = [...paras]

  for (let i = 0; i < out.length; i++) {
    const host = out[i]
    if (!host || host.length < MIN_LEN) continue
    let cur = host
    // 反复检查，直到这一段不再内含其他段（最多 5 次，防死循环）
    for (let round = 0; round < 5; round++) {
      let hitIdx = -1
      let hitAt = -1
      let hitLen = 0
      for (let j = 0; j < out.length; j++) {
        if (j === i) continue
        const other = out[j]
        // 只找明显更短的段，避免互相吞掉
        if (!other || other.length < MIN_LEN || other.length >= cur.length) continue
        const at = cur.indexOf(other)
        if (at >= 0 && other.length > hitLen) {
          hitIdx = j
          hitAt = at
          hitLen = other.length
        }
      }
      if (hitIdx < 0) break
      // 把宿主里那份副本删掉，保留独立存在的那一段
      cur = (cur.slice(0, hitAt) + cur.slice(hitAt + hitLen)).replace(/\n{3,}/g, '\n\n').trim()
      chars += hitLen
      removed++
    }
    out[i] = cur
  }

  /**
   * 处理**部分重叠**：长段的尾部抄了另一段的开头。
   *
   * 实测 p89 的真实形态：
   * ```
   * 段0 = [87 字正文] + [段1 的前 888 字]        ← 尾部抄了段1 的大半
   * 段1 = [888 字正文] + [344 字独有内容]        ← 自己还有独有的尾巴
   * ```
   * 这种既不是「完全相同」也不是「完整包含」，前两种检测都抓不到，
   * 于是 `2.2.8` 出现两次，下游会切出两套一样的题。
   *
   * 这里只裁掉**长段尾部那段与短段开头相同的部分**——
   * 因为「重复」和「独有」的边界很清晰：重合的是短段开头，长段尾部多余出来的是新内容。
   * 裁完两段各自保留自己的独有部分，内容不丢。
   *
   * 保守起见要求重合长度 >= 200 字：太短的重合是正常行文（都在讲同一个概念），
   * 裁掉会伤正文。
   */
  const MIN_OVERLAP = 200
  for (let i = 0; i < out.length; i++) {
    const a = out[i]
    if (!a || a.length < MIN_OVERLAP) continue
    for (let j = 0; j < out.length; j++) {
      if (i === j) continue
      const b = out[j]
      if (!b || b.length < MIN_OVERLAP) continue

      // 段 a 的尾部是否等于段 b 的开头（找最长重合）
      let overlap = 0
      const maxTry = Math.min(a.length, b.length)
      for (let L = maxTry; L >= MIN_OVERLAP; L--) {
        if (a.endsWith(b.slice(0, L))) {
          overlap = L
          break
        }
      }
      if (!overlap) continue
      // a 裁掉尾部那段重复
      const trimmed = a.slice(0, a.length - overlap).trim()
      if (trimmed.length < 20) continue
      out[i] = trimmed
      chars += overlap
      removed++
      break
    }
  }

  const kept = out.filter((p) => p.trim().length > 0)
  return { kept, chars, removed }
}

/**
 * 判断一页的清洗产物是否「明显不像这一页」，不合格就抛错。
 *
 * 抽成函数是因为单页路径和批量路径都要用，**两处判据必须完全一致**——
 * 否则一旦走了合批，校验就被绕过，事故会从「单页偶发」变成「整批静默」。
 *
 * 三条判据，堵的是三类真实事故：
 *   1. 把提示语抄回来（模型把指令当正文）
 *   2. 绝对长度过短（模型基本没输出）
 *   3. **相对覆盖率过低**（模型写了一半就 finish=stop，HTTP 200 看不出异常）
 *
 * 第 3 条是最要紧的：p207 原文 1348 字符、产物 91 字符（7%），
 * `finish_reason=stop`、状态码 200，就这么写进了缓存。
 * 内容是断在「逻辑地址结构为」的半个题干，下游会当成一页完整的题目。
 *
 * 阈值 0.35 的来历：清洗要去页眉页脚、合并断行，健康页实测多在 0.8~2.0
 * （超过 1 是模型把代码/表格展开了）。只剩三成不是「简洁」，是漏了整段。
 * 只在原文 >= 300 字符时判：图片为主的页文本层可能只有几十字符，
 * 那种页产物比原文长很正常，拿比例卡会误杀。
 */
export function assertPageCoverage(markdown: string, page: number, native?: string): void {
  if (/没有可用文本层|全部内容请从图片读取|按系统要求逐字转录|一切以图片为准/.test(markdown)) {
    throw new Error(`第 ${page} 页把提示语当成正文抄了回来（输出含指令原文），需重跑`)
  }
  if (markdown.length < 60) {
    throw new Error(`第 ${page} 页清洗输出过短（${markdown.length} 字符），疑似未真正转录，需重跑`)
  }
  const nativeLen = native?.trim().length ?? 0
  if (nativeLen >= 300) {
    const ratio = markdown.length / nativeLen
    if (ratio < 0.35) {
      throw new Error(
        `第 ${page} 页清洗产物明显偏少（${markdown.length} 字符 / 原文 ${nativeLen} 字符 = ` +
          `${(ratio * 100).toFixed(0)}%），疑似只洗了一半，需重跑`,
      )
    }
  }
}

/**
 * 压掉「用符号硬画图表」产生的大段噪声。
 *
 * ## 现象
 *
 * 模型遇到流程图/表格时，偶尔不写占位符，而是用 `→` `|` `─` 硬画。
 * 实测 p305 一页产出 **2185 行纯 `→`**（占该页 98% 的行），
 * 正文被挤进 9978 字符里只剩几百字有效内容。
 *
 * ## 为什么必须处理
 *
 * 这些行既不是正文也不是有效图表——`→` 重复两千遍没有传递任何信息，
 * 却会把下游分节和切题全部带偏（当成一个超长段落处理）。
 *
 * ## 处理方式
 *
 * **连续** 3 行以上的纯符号行，整块换成一行占位符，保留"此处有图"的位置信息。
 * 零散的符号行（表格边框、单个箭头）原样保留——那可能是有效内容的组成部分。
 */
export function collapseSymbolNoise(markdown: string): { text: string; collapsed: number } {
  const lines = markdown.split('\n')
  const out: string[] = []
  let run: string[] = []
  let collapsed = 0

  const isSymbolLine = (s: string): boolean =>
    s.trim() !== '' && /^[\s→←↑↓|│─┌┐└┘├┤┬┴┼\-–—·.]+$/.test(s)

  const flushRun = (): void => {
    if (run.length >= 3) {
      out.push('⟦图表：原图为流程图/表格，此处无法逐字转录⟧')
      collapsed += run.length
    } else {
      out.push(...run)
    }
    run = []
  }

  for (const line of lines) {
    if (isSymbolLine(line)) {
      run.push(line)
      continue
    }
    flushRun()
    out.push(line)
  }
  flushRun()

  if (!collapsed) return { text: markdown, collapsed: 0 }
  // 整块被换成一行后可能留下连续空行，收一下
  return { text: out.join('\n').replace(/\n{4,}/g, '\n\n\n'), collapsed }
}

export function normalizeCleanOutput(raw: string): string {
  let s = (raw ?? '').trim()
  const fence = s.match(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n?```$/i)
  if (fence?.[1]) s = fence[1].trim()
  if (s.startsWith('{')) {
    try {
      const o = JSON.parse(s) as Record<string, unknown>
      const t = o.markdown ?? o.text ?? o.content
      if (typeof t === 'string' && t.trim()) s = t.trim()
    } catch {
      // 不是合法 JSON 就当正文，别吞内容
    }
  }
  // 自述污染在这里统一剥掉：单页路径和批量路径都走这个函数，不需要各自记得调
  const clean = stripSelfTalk(s).text
  // 页眉页脚（prompt 要求了但模型照抄）在这里按位置剥掉，绝不动正文中间
  const noHeader = stripRunningHeaders(clean)
  // 整段重复也在这里去掉，理由同上：两个调用路径都必须经过
  const deduped = dedupeParagraphs(noHeader).text
  // 符号噪声（模型用箭头硬画图表）同样在这里压掉
  return collapseSymbolNoise(deduped).text
}

/** 把逐页结果拼成一份可导入的 md。**失败页留可见占位**，绝不静默缺页。 */
export function assembleMarkdown(
  pages: CleanPageOut[],
  meta: { source: string; model: string; dpi: number; effort?: string },
): string {
  const head =
    `<!-- 视觉清洗产物 v${CLEAN_VERSION} · source=${meta.source} · model=${meta.model} · dpi=${meta.dpi}` +
    (meta.effort && meta.effort !== 'default' ? ` · reasoning=${meta.effort}` : '') +
    ` -->\n` +
    `<!-- 下游请按 page 标记分页；不要再使用原 PDF 的文本层 -->`
  const body = pages
    .map((p) => {
      const content = p.markdown?.trim() || `<!-- 第 ${p.page} 页清洗失败：${p.failed ?? '未知原因'} -->`
      return `<!-- page ${p.page} -->\n${content}`
    })
    .join('\n\n')
  return `${head}\n\n${body}\n`
}

const execFileAsync = promisify(execFile)

/**
 * 图注行 `⟦图2.7：多线程模型⟧`、`⟦图：主机甲与乙的时序图⟧`（模型读不到图号时只给描述）、
 * bbox 注释行 `<!-- fig:2.7|bbox=150,412,845,605 -->`。
 *
 * 图号用 `*?` 而不是 `+?`：无号图（时序图、示意图常常没有「图 x.y」）以前整行匹配不上，
 * 裁出来的图 alt 只剩 `图 1` 这种占位符——描述文字明明写在图上却丢了。
 */
const FIG_CAPTION_RE = /^⟦\s*图\s*([^：:]*?)\s*[：:]\s*(.+?)\s*⟧\s*$/
const FIG_BOX_RE = /^<!--\s*fig:([^|\s]+)\s*\|\s*bbox\s*=\s*([^>]*?)\s*-->\s*$/
const PAGE_MARK_RE = /^<!--\s*page\s+(\d+)\s*-->\s*$/

export interface FigureBox {
  page: number
  no: string
  caption: string
  /** 0–1000 归一化：模型不知道渲染 dpi，只能用相对坐标 */
  bbox: [number, number, number, number]
  /** bbox 注释在整份 md 里的行号，用来把该行换成图片链接 */
  line: number
}

/**
 * 从清洗产物里抽出所有图的 bbox。
 *
 * B 方案（R59 续）实测：模型给 0–1000 归一化坐标 5 次 0 次越界，两次同页差 ≤2% 页宽，
 * 且天然把图注与贴边标注框进来（比位图连通域裁得完整）。所以这里只做**机械校验**：
 * 四个数、0–1000、不倒置。图注往前容忍 3 行（提示词要求紧邻，但模型偶尔插空行）。
 * 页码从 `<!-- page N -->` 归属，跨页不会串。
 */
export function parseFigureBoxes(markdown: string): { boxes: FigureBox[]; problems: string[] } {
  const lines = markdown.split(/\r?\n/)
  const boxes: FigureBox[] = []
  const problems: string[] = []
  let page = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    const pm = line.match(PAGE_MARK_RE)
    if (pm) {
      page = Number(pm[1])
      continue
    }
    const m = line.match(FIG_BOX_RE)
    if (!m) continue
    const no = (m[1] ?? '').trim()
    const raw = (m[2] ?? '').split(',').map((s) => s.trim())
    if (raw.length !== 4 || raw.some((s) => !/^-?\d+(?:\.\d+)?$/.test(s))) {
      problems.push(`第 ${page} 页图 ${no} 的 bbox 不是四个数字：${m[2]}`)
      continue
    }
    const b = raw.map(Number) as [number, number, number, number]
    if (b.some((v) => v < 0 || v > 1000) || b[2]! <= b[0]! || b[3]! <= b[1]!) {
      problems.push(`第 ${page} 页图 ${no} 的 bbox 越界或倒置：[${b.join(',')}]`)
      continue
    }
    let caption = ''
    for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
      const cm = lines[j]!.trim().match(FIG_CAPTION_RE)
      if (cm) {
        // 无图号时不要拼出「图 描述」这种双空格的怪东西
        const no = cm[1]!.trim()
        const text = cm[2]!.trim()
        caption = no ? `图${no} ${text}` : text
        break
      }
    }
    boxes.push({ page, no, caption, bbox: b, line: i })
  }
  return { boxes, problems }
}

/** 把 bbox 注释行换成 `![图注](url)`；没裁到图的行原样保留（下游仍可自行裁）。 */
export function insertFigureImages(
  markdown: string,
  boxes: FigureBox[],
  urlFor: (box: FigureBox, index: number) => string | undefined,
): string {
  const replace = new Map<number, string>()
  boxes.forEach((b, i) => {
    const url = urlFor(b, i)
    if (url) replace.set(b.line, `![${b.caption || `图 ${b.no}`}](${url})`)
  })
  return markdown
    .split(/\r?\n/)
    .map((l, i) => replace.get(i) ?? l)
    .join('\n')
}

interface CroppedFigure {
  page: number
  no: string
  png: string
  caption: string
  width: number
  height: number
}

/** 定位裁图侧车（与 parse.ts / figures.ts 同一套「往上找仓库根」）。 */
function resolveCropScript(): string | null {
  const direct = join(process.cwd(), 'scripts', 'ocr', 'crop_figures.py')
  if (existsSync(direct)) return direct
  let dir = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  for (let i = 0; i < 6; i++) {
    const p = join(dir, 'scripts', 'ocr', 'crop_figures.py')
    if (existsSync(p)) return p
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/** 侧车 stdout 可能被底层库的警告污染：从后往前找第一个能解析的 JSON 行。 */
function lastJsonLine<T>(stdout: string): T | null {
  const lines = stdout.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim()
    if (!line?.startsWith('{')) continue
    try {
      return JSON.parse(line) as T
    } catch {
      // 继续往前
    }
  }
  return null
}

/** 按模型给的 bbox 从渲染 PNG 裁图，并把图片链接插回 Markdown。 */
async function cropFigures(
  markdown: string,
  renderedPages: Array<{ page: number; path?: string; error?: string }>,
  opts: { assetsDir: string; urlPrefix: string; python: string; cacheDir: string },
): Promise<{ markdown: string; figures: CroppedFigure[]; problems: string[] }> {
  const parsed = parseFigureBoxes(markdown)
  if (!parsed.boxes.length) return { markdown, figures: [], problems: parsed.problems }
  const script = resolveCropScript()
  if (!script) {
    return { markdown, figures: [], problems: [...parsed.problems, '找不到 scripts/ocr/crop_figures.py'] }
  }

  const pngByPage = new Map<number, string>()
  for (const p of renderedPages) if (p.path && !p.error) pngByPage.set(p.page, p.path)
  // `--merge-into` 时 md 里还留着没重洗页的 bbox 注释，那些页这次没渲染 → 没有 PNG。
  // 把空路径丢给侧车只会换来一句莫名报错，这里直接跳过并点名（旧页通常已是 `![]()` 链接）。
  const boxes = parsed.boxes.filter((b) => pngByPage.has(b.page))
  const missingPages = [...new Set(parsed.boxes.filter((b) => !pngByPage.has(b.page)).map((b) => b.page))]
  const problems = [...parsed.problems]
  if (missingPages.length) {
    problems.push(`第 ${missingPages.join('、')} 页没有渲染图，跳过 ${parsed.boxes.length - boxes.length} 张图的裁剪`)
  }
  if (!boxes.length) return { markdown, figures: [], problems }
  const specPages = [...new Set(boxes.map((b) => b.page))].map((page) => ({
    page,
    png: pngByPage.get(page) ?? '',
    figs: boxes
      .filter((b) => b.page === page)
      .map((b) => ({ no: b.no, bbox: b.bbox, caption: b.caption })),
  }))
  const specPath = join(opts.cacheDir, 'figure-crop-spec.json')
  await writeFile(specPath, JSON.stringify({ out_dir: opts.assetsDir, pages: specPages }), 'utf8')

  type CropOut = { error?: string; figures?: CroppedFigure[]; problems?: string[] }
  let out: CropOut | null
  try {
    const { stdout } = await execFileAsync(opts.python, [script, '--spec', specPath], {
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    })
    out = lastJsonLine<CropOut>(stdout)
  } catch (e) {
    return {
      markdown,
      figures: [],
      problems: [...problems, `裁图侧车失败：${(e as Error).message.slice(0, 140)}`],
    }
  }
  if (!out || out.error) {
    return { markdown, figures: [], problems: [...problems, out?.error ?? '裁图侧车没有输出'] }
  }
  const byKey = new Map<string, string>()
  for (const f of out.figures ?? []) byKey.set(`${f.page}|${f.no}`, `${opts.urlPrefix}/${basename(f.png)}`)
  const md = insertFigureImages(markdown, boxes, (b) => byKey.get(`${b.page}|${b.no}`))
  return { markdown: md, figures: out.figures ?? [], problems: [...problems, ...(out.problems ?? [])] }
}

async function defaultCleanPage(
  cfg: LLMConfig,
  imagePath: string,
  page: number,
  o: {
    native?: string
    maxTokens?: number
    timeoutMs?: number
    reasoningEffort?: 'low' | 'default'
    apiKey?: string
  },
): Promise<CleanPageResult> {
  const t0 = Date.now()
  const url = await dataUrlOf(imagePath)
  const budget = o.maxTokens ?? DEFAULT_VISION_MAX_TOKENS
  /**
   * 注意三件事，都是实测踩出来的：
   *
   * 1. **不要把页码写进消息里**。GLM-4.1V-Thinking-Flash 会把「清洗第 70 页」当成校验条件：
   *    看到图上印的是 59，就回答「你提供的图片是第59页，未包含第70页信息」并拒绝转录。
   *    我们传的是 PDF 物理页，与书上印刷页码本来就差十来页。页码归位是程序的事。
   *
   * 2. **图片必须排在文字前面**。曾经把提示文字放在图片前，结果有页面把
   *    「（这一页没有可用文本层，全部内容请从图片读取。）」这整句**当成正文抄了出来**——
   *    24 个字符的「产物」，实际上是我们的提示语。图在前、字在后，模型才不会把它当内容。
   *
   * 3. 没有文本层时**什么都不要发**。一句交代都没有，比发一句可能被抄走的话安全。
   */
  const userContent: Array<
    { type: 'image_url'; image_url: { url: string } } | { type: 'text'; text: string }
  > = [{ type: 'image_url', image_url: { url } }]
  if (o.native?.trim()) {
    userContent.push({
      type: 'text',
      text:
        `上面这张图是教材的一页，请按系统要求逐字转录。\n\n` +
        `下面是从 PDF 抽出的文本层，仅供确认阅读顺序；可能有错字、乱码、表格碎片，` +
        `**一切以图片为准**，文本层与图片不一致时按图片写：\n\n` +
        o.native.trim(),
    })
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: CLEAN_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ]

  /**
   * 多 key 轮转：key 池分配给本轮使用的 key 覆盖掉 cfg 里的那个。
   *
   * 智谱的并发额度按 key 计（每 key 实测只能同时处理 1 个请求），
   * 所以「N 个 key」就是唯一的加速手段；这里不改并发数，只换 key。
   */
  const callCfg = o.apiKey ? { ...cfg, apiKey: o.apiKey } : cfg

  // 截断的清洗比失败更坏：看起来成功，实际后半页没了。只在这种情形加大预算重跑一轮。
  let lastErr: Error | null = null
  let truncated = false
  for (let round = 0; round < 2; round++) {
    const maxTokens = round === 0 ? budget : budget + 8192
    try {
      const r = await withTransientRetry(
        () =>
          chatDetailed(callCfg, messages, {
            maxTokens,
            temperature: 0,
            timeoutMs: o.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS,
            ...(o.reasoningEffort && o.reasoningEffort !== 'default'
              ? { extraBody: { reasoning_effort: o.reasoningEffort } }
              : {}),
          }),
        {},
      )
      if (r.truncated) {
        truncated = true
        throw new Error(`清洗输出超出预算被截断（max_tokens=${maxTokens}），该页可能只洗了一半`)
      }
      const markdown = normalizeCleanOutput(r.content)
      if (!markdown) throw new Error('视觉清洗返回空正文')
      /**
       * 把「看起来成功、实际没内容」的输出拦在这里。
       *
       * 实测 GLM-4.1V-Thinking-Flash 有整页只回二三十个字符的情况，`finish=stop`、HTTP 200，
       * 流水线会当作成功写进缓存——比报错危险得多，因为它静默地让这一页永久变成空壳。
       * 三种典型形态：
       *   - 只有一行表头加一个图注（`| 修改位 M | 外存地址 |`）
       *   - 把我们自己的提示语抄回来（「这一页没有可用文本层」）
       *   - 半句话就收尾（「以下三种」）
       *
       * 判据用**绝对长度 + 是否含提示语特征串**，而不是 lint 正文内容：
       * 短页确实存在（整页一张图），所以只在「短得离谱 **且** 不像正常正文」时才判失败。
       */
      assertPageCoverage(markdown, page, o.native)
      const warnings: string[] = []
      if (round > 0) warnings.push(`第 ${page} 页首轮被截断，已加大预算重跑`)
      if (/\u27e6\?\u27e7/.test(markdown)) warnings.push(`第 ${page} 页有看不清的符号，已按 ⟦?⟧ 保留`)
      return { markdown, warnings, ms: Date.now() - t0 }
    } catch (e) {
      lastErr = e as Error
      truncated = /超出预算|被截断/.test((e as Error).message)
      if (!truncated) break
    }
  }
  throw lastErr ?? new Error('清洗失败')
}

function pageCachePath(cacheDir: string, page: number): string {
  return join(cacheDir, `p${String(page).padStart(4, '0')}.json`)
}

/**
 * 一次调用转录多页，再把结果按 `<!-- page N -->` 标记拆回各页。
 *
 * ## 为什么值得合并
 *
 * 单页调用的固定开销（连接、预填充、模型起手）在一页只输出 1500 字时占比很高。
 * 实测 2 页合一次，每页成本从 120s 降到 75s。
 *
 * ## 为什么必须能拆回去
 *
 * 缓存、失败重试、页码对齐都以单页为单位。合并只是为了省请求，**产物必须逐页可寻址**。
 * 因此这里强制要求输出带页标记，且标记必须覆盖本批所有页；少一个就整批判失败重跑单页——
 * 「页归属错了」比「这页没洗」危险得多，前者会静默把 A 页内容记到 B 页头上。
 */
async function cleanPagesBatch(
  cfg: LLMConfig,
  items: Array<{ page: number; path: string; native?: string }>,
  o: { maxTokens?: number; timeoutMs?: number; reasoningEffort?: 'low' | 'default'; apiKey?: string },
): Promise<Array<{ page: number; markdown: string; warnings: string[] }>> {
  const pages = items.map((i) => i.page)
  const urls = await Promise.all(items.map((i) => dataUrlOf(i.path)))
  const nat = items
    .filter((i) => i.native?.trim())
    .map((i) => `【第 ${i.page} 页文本层（仅供确认顺序，可能有错乱）】\n${i.native!.trim()}`)
    .join('\n\n')

  /**
   * 输出预算 = 每页预算 × 页数，但**不能超过模型硬上限**。
   *
   * 智谱的 `max_tokens` 上限是 16384，超了直接 400
   * （实测报错原文：`max_tokens参数非法：限制数值范围[1,16384]`）。
   * 而这里原本是 `8192 × 页数`，2 页刚好 16384 擦边通过、3 页就必然 400——
   * 表现出来是「合批全部失败然后逐页回退」，日志只留一行 400，很难看出是预算问题。
   *
   * 所以按 provider 封顶：够用就行，多给没用还会炸。
   */
  const perPage = o.maxTokens ?? DEFAULT_VISION_MAX_TOKENS
  const cap = cfg.provider === 'zhipu' ? 16384 : 32768
  const budget = Math.min(perPage * items.length, cap)
  /**
   * 页码只以「第几张图」的形式出现，绝不说「清洗第 70 页」。
   *
   * GLM-4.1V-Thinking-Flash 会把后者当成校验条件，发现图上印的不是 70 就拒答；
   * 而 PDF 物理页与印刷页码本来就差十来页。用「第 1 张 / 第 2 张」它就不会去比对页面上的数字。
   * 「绝对不要使用页面上印刷的页码」这句必须留着：只给编号映射表时它会漏输出一页。
   *
   * **图片排在文字前**：文字在前时模型会把提示语当正文抄进结果（见 `defaultCleanPage` 的注释）。
   */
  const seq = pages.map((p, i) => `第 ${i + 1} 张 = ${p}`).join('，')
  const userText =
    `上面有 ${items.length} 张教材页面的图片，按顺序转录。\n` +
    `标记编号对照：${seq}。\n` +
    `**每页开头必须单独一行写 <!-- page N -->**，N 用上面对照表里的编号，一页都不能漏、不能合并。\n` +
    `**绝对不要使用页面上印刷的页码**，那个数字与我们无关。` +
    (nat
      ? `\n\n下面是从 PDF 抽出的文本层，仅供确认阅读顺序；可能有错字、乱码、表格碎片，` +
        `**一切以图片为准**：\n\n${nat}`
      : '')

  const messages: ChatMessage[] = [
    { role: 'system', content: CLEAN_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        ...urls.map((u) => ({ type: 'image_url' as const, image_url: { url: u } })),
        { type: 'text', text: userText },
      ],
    },
  ]

  const r = await withTransientRetry(
    () =>
      chatDetailed(o.apiKey ? { ...cfg, apiKey: o.apiKey } : cfg, messages, {
        maxTokens: budget,
        temperature: 0,
        timeoutMs: o.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS,
        ...(o.reasoningEffort && o.reasoningEffort !== 'default'
          ? { extraBody: { reasoning_effort: o.reasoningEffort } }
          : {}),
      }),
    {},
  )
  if (r.truncated) {
    throw new Error(`批量清洗输出超出预算被截断（max_tokens=${budget}），本批 ${items.length} 页需改回单页`)
  }

  // 按页标记切开。标记之外的前置内容若出现在第一页标记之前，并入第一页，避免丢正文。
  const text = r.content ?? ''
  const re = /<!--\s*page\s+(\d+)\s*-->/g
  const marks: Array<{ page: number; start: number; end: number }> = []
  for (let m = re.exec(text); m; m = re.exec(text)) {
    marks.push({ page: Number(m[1]), start: m.index, end: m.index + m[0].length })
  }
  if (!marks.length) throw new Error('批量清洗输出里没有任何页标记，无法按页归位')

  const got = new Map<number, string>()
  for (const [i, mk] of marks.entries()) {
    const next = marks[i + 1]
    const body = text.slice(mk.end, next ? next.start : text.length)
    got.set(mk.page, (got.get(mk.page) ?? '') + body)
  }
  // 首个标记之前的文字（模型可能把导语写在那儿）算进第一页
  const head = text.slice(0, marks[0]!.start).trim()
  if (head && pages[0] !== undefined) got.set(pages[0], head + '\n\n' + (got.get(pages[0]) ?? ''))

  const missing = pages.filter((p) => !(got.get(p) ?? '').trim())
  if (missing.length) {
    throw new Error(`批量清洗缺页标记或该页为空：${missing.join('、')}（本批 ${pages.join('、')}）`)
  }

  return items.map((it) => {
    const markdown = normalizeCleanOutput(got.get(it.page) ?? '')
    // 批量路径与单页路径必须用同一套判据，否则「合批就绕过校验」
    assertPageCoverage(markdown, it.page, it.native)
    const warnings: string[] = []
    if (/\u27e6\?\u27e7/.test(markdown)) warnings.push(`第 ${it.page} 页有看不清的符号，已按 ⟦?⟧ 保留`)
    return { page: it.page, markdown, warnings }
  })
}


interface CleanCacheFile {
  markdown: string
  model: string
  dpi: number
  v: number
  file: string
  /** 缺字段 = 旧缓存（默认档），不能因为升级就全本重洗 */
  effort?: string
}

async function readCleanCache(
  cacheDir: string,
  page: number,
  ctx: { model: string; dpi: number; file: string; effort: string },
): Promise<CleanCacheFile | null> {
  try {
    const raw = JSON.parse(await readFile(pageCachePath(cacheDir, page), 'utf8')) as CleanCacheFile
    if (raw?.model !== ctx.model || raw?.dpi !== ctx.dpi || raw?.v !== CLEAN_VERSION || raw?.file !== ctx.file) return null
    if ((raw.effort ?? 'default') !== ctx.effort) return null
    return typeof raw.markdown === 'string' && raw.markdown.trim() ? raw : null
  } catch {
    return null
  }
}

/**
 * 主入口：逐页渲染 → 视觉清洗 → 页级缓存 → 拼成一份 md。
 *
 * 断点续跑：每页成功立刻落缓存；失败页在 md 里留 `<!-- 清洗失败 -->` 占位并计 failed_pages，
 * 绝不把「少了一页」伪装成「这页没内容」。
 */
export async function cleanPdfToMarkdown(filePath: string, opts: CleanOptions = {}): Promise<CleanResult> {
  const t0 = Date.now()
  const cfg = opts.cfg ?? loadVisionConfig()
  if (!cfg.apiKey || cfg.provider === 'mock') {
    throw new Error(`视觉模型没有 API key（provider=${cfg.provider}）。需配 LLM_VISION_MODEL 与对应 *_API_KEY`)
  }
  const python = await resolveRenderPython(opts.python)
  if (!python && !opts.renderOverride) {
    throw new Error('没有可用的 python 渲染环境：需 pip install pymupdf，并用 AKG_OCR_PYTHON 指向它')
  }

  const dpi = opts.dpi ?? 200
  const bytes = await readFile(resolve(filePath))
  const fileHash = createHash('sha256').update(bytes).digest('hex')
  const cacheDir = opts.cacheDir ?? join(process.cwd(), '.cache', 'vision-clean', fileHash.slice(0, 16))
  await mkdir(cacheDir, { recursive: true })

  const rendered = opts.renderOverride
    ? { engine: opts.renderOverride.engine, pages: opts.renderOverride.pages, ms: opts.renderOverride.ms }
    : await renderPages(filePath, opts.pages, dpi, join(cacheDir, 'png'), python!, opts.force ?? false)

  const effort = opts.reasoningEffort ?? 'default'
  const ctx = { model: cfg.model, dpi, file: fileHash, effort }
  const cleanPage = opts.cleanPage ?? ((p: string, n: number, o: Parameters<CleanPageFn>[2]) => defaultCleanPage(cfg, p, n, o))

  const out = new Map<number, CleanPageOut>()
  const todo: Array<{ page: number; path: string; native?: string }> = []
  const total = rendered.pages.length
  let done = 0
  const report = (info: Parameters<NonNullable<CleanOptions['onProgress']>>[0]): void => {
    done++
    opts.onProgress?.({ ...info, done, total })
  }

  for (const p of rendered.pages) {
    if (p.error || !p.path) {
      out.set(p.page, { page: p.page, failed: `渲染失败：${p.error ?? '未返回图片路径'}` })
      report({ page: p.page, done: 0, total: 0, ok: false, ms: 0, error: p.error ?? '未返回图片路径' })
      continue
    }
    if (!opts.force) {
      const hit = await readCleanCache(cacheDir, p.page, ctx)
      if (hit) {
        out.set(p.page, { page: p.page, markdown: hit.markdown, cached: true })
        report({ page: p.page, done: 0, total: 0, ok: true, ms: 0, cached: true })
        continue
      }
    }
    const native = opts.withNativeText ? opts.nativeText?.(p.page)?.trim() : undefined
    todo.push({ page: p.page, path: p.path, ...(native ? { native } : {}) })
  }

  /**
   * 并发数 = 同时在跑的 worker 数。
   *
   * 多 key 时**以 key 数为准**：每个 key 只允许 1 个在飞，开得比 key 多毫无收益
   * （多出来的 worker 只会排在 key 池里等），开得比 key 少则浪费额度。
   * 单 key 时仍尊重显式传入的 concurrency（老行为不变）。
   */
  const keyCount = (opts.apiKeys?.length ? opts.apiKeys : collectProviderKeys(cfg.provider)).length
  const conc = Math.max(
    1,
    Math.min(keyCount > 1 ? keyCount : (opts.concurrency ?? 2), todo.length || 1),
  )
  // 每批几页。batchSize=1 时走原单页路径，行为与旧版完全一致。
  const batch = Math.max(1, opts.batchSize ?? 1)
  let cursor = 0
  let llmCalls = 0

  /**
   * key 池：每个 key 同时只跑一个请求。
   *
   * 智谱的并发额度按 key 计（每 key 实测只能同时处理 1 个，第 2 个 1 秒内 429/1302），
   * 所以「3 个 key」就该开 3 个 worker，而不是把 concurrency 调大——
   * 调大只会让同一个 key 撞自己的限。
   *
   * 若调用方显式给了 concurrency，就按它来（但池子仍保证同 key 不重叠）。
   */
  const keys = opts.apiKeys?.length ? opts.apiKeys : collectProviderKeys(cfg.provider)
  const keyPool = keys.length > 1 ? createKeyPool(keys) : null

  /** 单页路径（batch=1 或整批失败后的回退） */
  const cleanOne = async (item: { page: number; path: string; native?: string }): Promise<void> => {
    const t1 = Date.now()
    const run = async (apiKey?: string): Promise<void> => {
      const r = await cleanPage(item.path, item.page, {
        ...(item.native ? { native: item.native } : {}),
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        reasoningEffort: opts.reasoningEffort,
        ...(apiKey ? { apiKey } : {}),
      })
      llmCalls++
      out.set(item.page, { page: item.page, markdown: r.markdown, warnings: r.warnings })
      await writeFile(
        pageCachePath(cacheDir, item.page),
        JSON.stringify({ markdown: r.markdown, model: ctx.model, dpi: ctx.dpi, v: CLEAN_VERSION, file: ctx.file, effort }),
        'utf8',
      )
      report({ page: item.page, done: 0, total: 0, ok: true, ms: Date.now() - t1 })
    }
    try {
      if (keyPool) await keyPool.withKey((k) => run(k))
      else await run(keys[0])
    } catch (e) {
      // 单页失败不拖垮整份：其它页照常落缓存，但失败必须可见
      const msg = (e as Error).message.slice(0, 180)
      out.set(item.page, { page: item.page, failed: msg })
      report({ page: item.page, done: 0, total: 0, ok: false, ms: Date.now() - t1, error: msg })
    }
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      // 一次领一批：并发语义是「同时有几批在飞」，与 batch=1 时一致
      const items: Array<{ page: number; path: string; native?: string }> = []
      for (let i = 0; i < batch; i++) {
        const it = todo[cursor++]
        if (!it) break
        items.push(it)
      }
      if (!items.length) return

      /**
       * 走批量还是单页。
       *
       * 条件用 `opts.cleanPage` 而不是 `opts.cfg`：cfg 一定是有的（上面 `opts.cfg ?? loadVisionConfig()`），
       * 判 cfg 会让这条永远为假。真正的区别是**调用方是否注入了自己的单页实现**——
       * 注入者（测试替身）只支持一次一页，必须尊重它，否则批量路径会绕过替身直连真实端点。
       *
       * 另外：页数超出模型输出预算能容纳的量时，也退回单页。
       * 智谱 max_tokens 硬顶 16384，按每页 8192 算只够 2 页；再多就是发个注定 400 的请求，
       * 白白浪费一轮往返（还会在日志里留一行看不出原因的 "zhipu 400"）。
       */
      const perPageTokens = opts.maxTokens ?? DEFAULT_VISION_MAX_TOKENS
      const capTokens = cfg.provider === 'zhipu' ? 16384 : 32768
      const fitsInBudget = perPageTokens * items.length <= capTokens
      if (items.length === 1 || opts.cleanPage || !fitsInBudget) {
        for (const it of items) await cleanOne(it)
        continue
      }

      const t1 = Date.now()
      try {
        const doBatch = (apiKey?: string) =>
          cleanPagesBatch(cfg, items, {
            ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            reasoningEffort: opts.reasoningEffort,
            ...(apiKey ? { apiKey } : {}),
          })
        const results = keyPool ? await keyPool.withKey((k) => doBatch(k)) : await doBatch(keys[0])
        llmCalls++
        for (const r of results) {
          out.set(r.page, { page: r.page, markdown: r.markdown, warnings: r.warnings })
          await writeFile(
            pageCachePath(cacheDir, r.page),
            JSON.stringify({ markdown: r.markdown, model: ctx.model, dpi: ctx.dpi, v: CLEAN_VERSION, file: ctx.file, effort }),
            'utf8',
          )
          report({ page: r.page, done: 0, total: 0, ok: true, ms: Math.round((Date.now() - t1) / results.length) })
        }
      } catch (e) {
        /**
         * 整批失败 → **逐页回退**，而不是标记这一批全失败。
         *
         * 多页合并只为一件事：省请求。合批后失败模式有两种——
         * 页面内容本身有问题（重跑单页也会失败），或只是这一批拼在一起超了服务端处理能力
         * （单页各自都能成）。回退单页能把后者救回来；直接整批记失败会让 1 次 504 废掉 2 页。
         */
        const msg = (e as Error).message.slice(0, 120)
        console.log(`  ↳ 批 ${items.map((i) => i.page).join('+')} 失败（${msg}），回退单页重试`)
        for (const it of items) await cleanOne(it)
      }
    }
  }
  await Promise.all(Array.from({ length: conc }, () => worker()))

  // 只重洗若干页时，其余页从既有产物搬过来——否则 `--pages 110` 会把整章覆盖成 1 页
  let reusedPages = 0
  const mergeWarnings: string[] = []
  if (opts.mergeInto) {
    const prevText = await readFile(resolve(opts.mergeInto), 'utf8')
    if (!/<!--\s*page\s+\d+\s*-->/.test(prevText)) {
      throw new Error(`--merge-into 的文件没有 <!-- page N --> 标记，按页合并会把全文当成第 1 页：${opts.mergeInto}`)
    }
    const samePages: number[] = []
    for (const p of splitMarkdownPages(prevText)) {
      const cur = out.get(p.page)
      if (!cur) {
        if (!p.text.trim()) continue
        out.set(p.page, { page: p.page, markdown: p.text, reused: true })
        reusedPages++
      } else if (!cur.markdown?.trim() && cur.failed) {
        // 重洗失败：保留旧内容，但 failed 留在页记录里（CLI 照样报错、退出码 1）
        out.set(p.page, { ...cur, markdown: p.text, reused: true })
        reusedPages++
        samePages.push(p.page)
      }
    }
    if (reusedPages === 0) mergeWarnings.push(`--merge-into 没有补进任何页（旧产物页码与本次不一致？）：${opts.mergeInto}`)
    if (samePages.length) mergeWarnings.push(`第 ${samePages.join('、')} 页重洗失败，已沿用旧正文（别当成本次结果）`)
  }
  const pages = [...out.values()].sort((a, b) => a.page - b.page)

  let textCleanMs = 0
  let textCleanChanged = 0

  /**
   * 第二步：LLM 文本清洗（页眉页脚、思维链泄漏、重复输出）。
   *
   * 放在这里而不是塞进视觉那次调用，有三个原因：
   *
   * 1. **不重跑第一步**。视觉转录是全流程最贵的环节（每页几十秒、要送图）。
   *    清洗只依赖文本，对已有缓存直接洗即可，换材料改规则也不用重新识别。
   * 2. 页眉形态因书而异，**只有 LLM 能按语义判断**。正则枚举不完，
   *    换一本材料就失效，还容易误伤真章标题（实测剥掉过第 1 章首页的大标题）。
   * 3. 跨页看得到上下文，判断「这行是不是重复」比单页更准。
   *
   * 失败时保留原文本——清洗是做减法，做不成最多脏一点；返回空就等于丢内容。
   */
  if (opts.textClean !== false) {
    const todo = pages.filter((p) => !p.failed && p.markdown?.trim())
    if (todo.length) {
      const t1 = Date.now()
      const cleaned = await cleanTextPages(
        todo.map((p) => ({ page: p.page, markdown: p.markdown! })),
        {
          cfg,
          ...(keys.length ? { keys } : {}),
          cacheDir: join(cacheDir, 'text-clean'),
          onProgress: (done, total) => {
            if (done % 20 === 0 || done === total) {
              console.log(`    文本清洗 ${done}/${total} 页…`)
            }
          },
          ...(opts.textCleanMaxTokens !== undefined ? { maxTokens: opts.textCleanMaxTokens } : {}),
          ...(opts.textCleanTimeoutMs !== undefined ? { timeoutMs: opts.textCleanTimeoutMs } : {}),
        },
      )
      let changed = 0
      for (const c of cleaned) {
        const cur = out.get(c.page)
        if (!cur || cur.failed) continue
        if (c.changed) changed++
        out.set(c.page, { ...cur, markdown: c.markdown })
      }
      textCleanMs = Date.now() - t1
      textCleanChanged = changed
      console.log(`  文本清洗：${cleaned.length} 页，改动 ${changed} 页，${(textCleanMs / 1000).toFixed(1)}s`)
    }
  }

  /**
   * 目录页要**从正文里剔掉**，不只是跳过大纲。
   *
   * 最初只在大纲里跳过目录页，正文照旧带着它们。后果很实际：
   * 第 1 章的题目抽取出来的答案被污染成「D 操作系统负责管理计算机系统的硬件和软件资」——
   * 那是目录里「1.1 操作系统的基本概念 ······ 1」这类行混进了答案区。
   *
   * 目录页对下游**没有任何价值**：章节结构由大纲提供，正文只需要真正的教学内容。
   */
  const tocPages: number[] = []
  const contentPages = pages.filter((p) => {
    if (p.failed || !p.markdown) return true
    if (looksLikeTocPage(p.markdown)) {
      tocPages.push(p.page)
      return false
    }
    return true
  })
  if (tocPages.length) {
    console.log(`  剔除目录页 ${tocPages.length} 页（不进正文、不进大纲）：p${tocPages.join('、p')}`)
  }

  let markdown = assembleMarkdown(contentPages, { source: basename(filePath), model: cfg.model, dpi, effort })
  let figuresCropped = 0
  let figureProblems: string[] = []
  if (opts.figures) {
    const cropped = await cropFigures(markdown, rendered.pages, {
      assetsDir: resolve(opts.figures.assetsDir),
      urlPrefix: opts.figures.urlPrefix ?? '/api/assets',
      python: opts.figures.python ?? python ?? 'python',
      cacheDir,
    })
    markdown = cropped.markdown
    figuresCropped = cropped.figures.length
    figureProblems = cropped.problems
  }
  /**
   * 大纲与正文是同一份产物的两个视图：按页顺序汇总各页抽出的标题条目。
   *
   * ## 去重键里**不能含页码**
   *
   * 同一个标题在书里只该出现一次。若去重键带上 page，页眉（`第2章 进程与线程`
   * 在 9 页里重复出现）就会每页各留一条，大纲里出现十几个「第2章」，
   * 下游按大纲切分时同一节被切十几遍。
   *
   * 所以键用「编号 + 标题」，**保留第一次出现的位置**——那才是这一章/节真正开始的地方。
   * 页眉残留即使没被 stripRunningHeaders 剥净，在这里也会被吃掉。
   */
  const outline: OutlineEntry[] = []
  const seenEntry = new Set<string>()
  // 目录页已在上面剔掉（contentPages），这里不必再判一次
  for (const p of contentPages) {
    if (p.failed || !p.markdown) continue
    for (const e of extractOutlineEntries(p.markdown, p.page)) {
      const key = `${e.label}\u0000${e.title}`
      if (seenEntry.has(key)) continue
      seenEntry.add(key)
      outline.push(e)
    }
  }
  return {
    markdown,
    outline,
    pages,
    failed_pages: pages.filter((p) => p.failed).length,
    cached_pages: pages.filter((p) => p.cached).length,
    llm_calls: llmCalls,
    ms: Date.now() - t0,
    model: cfg.model,
    dpi,
    file_hash: fileHash,
    figures_cropped: figuresCropped,
    figure_problems: figureProblems,
    reused_pages: reusedPages,
    merge_warnings: mergeWarnings,
  }
}

/** 落盘：父目录不存在就建；返回绝对路径。写 md 用 UTF-8、LF。 */
export async function writeCleanMarkdown(md: string, outPath: string): Promise<string> {
  const abs = resolve(outPath)
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, md, 'utf8')
  return abs
}

/** 缓存目录里已有多少页（给 CLI 打印「可续跑」用）。 */
export function countCleanCache(cacheDir: string): number {
  if (!existsSync(cacheDir)) return 0
  // 只数 pNNNN.json，不把 png/ 目录算进去
  return readdirSync(cacheDir).filter((f) => /^p\d{4}\.json$/.test(f)).length
}
