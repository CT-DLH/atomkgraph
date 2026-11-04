/**
 * 题目文本规范化：把 PDF 解析出来的「排版断行 / 图注残片 / 混用括号 / 零宽字符」收拾干净。
 *
 * 为什么放在切分之后、入库之前：
 *   - 切分本身依赖原文结构（题号、`A.` 标记、`①②` 空号），排版断行是它的输入，不能提前抹掉；
 *   - 入库前做，指纹与骨架（skeleton）都基于干净文本，**重跑同一份文档才稳定**——
 *     如果这层是模型做的，同一份 PDF 跑两次骨架会不一样，查重就永远召不回来（R39 的教训）。
 *
 * 所以这里**只做「确定能判对」的事**：不合并可疑行、不删拿不准的内容。
 * 规则修不了的（上标 `10°`→`10^8`、`仅IⅡI` 这种罗马数字被 OCR 打烂、`千扰`/`时问` 错字）
 * 留给可选的模型润色阶段，且那一层必须带「数字串不变」的校验。
 */

/** 句末标点：以这些收尾的行，后面的换行是**真的分段**，不能合并 */
const SENTENCE_END = /[。！？；：…”』」]$/

/**
 * 行尾算不算「话已说完」。
 *
 * `）` 要拆开看括号里是什么，否则两头都会错：
 *   - `（④）` / `（1M=10°）` 是句子**中间**的补充，后面还接着正文
 *     （`…传输层提供（④）\n的数据传送`、`…2MB(1M=10°)\n的文件`）；
 *   - `（）` 是题干的空，后面本该什么都没有——图注就从这儿开始
 *     （`…关系是（）。\n10Mb/s\nR2`）。
 *
 * 判错的两种后果：把一句话断成两行，或者把图注粘进题干。
 */
function isSentenceEnd(line: string): boolean {
  if (SENTENCE_END.test(line)) return true
  if (!/[）)]\s*$/.test(line)) return false
  const m = line.match(/[（(]([^（）()]*)[）)]\s*$/)
  if (!m) return true
  const inner = (m[1] ?? '').trim()
  if (!inner) return true // 空括号 = 题干的空
  if (/^[\u2460-\u2473\d]{1,2}$/.test(inner)) return false // 空号 `（④）`
  // 补充说明 `(1M=10°)`；带中文冒号的 `（注：1M=10%)` 不豁免——那是整句的收尾
  if (/[=＝]/.test(inner) && !/[：:，,。]/.test(inner)) return false
  return true
}

/** 这些开头的行是「新的一条」，不能并进上一行 */
const NEW_ITEM_STARTS: RegExp[] = [
  /^[A-H]\s*[.．、。]\s*/, // 选项
  /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/, // 多空题的空号
  /^【/, // 【2010 统考真题】
  /^[一二三四五六七八九十]{1,3}\s*[、.．]/, // 「一、单项选择题」
  /^\d{1,3}\s*[.．、]\s*/, // 题号
]

/** 中文句读：出现在「行」里就说明这是正文，不是图注 */
const CJK_PUNCT = /[。，、；：？！“”‘’（）《》〈〉]/

/**
 * 两行之间是不是「排版换行」而非「真换行」。
 *
 * 判据只有一条：**上一行没有句末标点**。这一条在真实语料上很干净——
 * PDF 每 40 字硬断一次，断点几乎从不落在句号上；而真正的分段（知识点条目、
 * 多空题的 ①②③）要么以标点收尾，要么以标记开头，两条兜住。
 */
function isHardWrap(prev: string, next: string): boolean {
  if (!prev || isSentenceEnd(prev)) return false
  return !NEW_ITEM_STARTS.some((re) => re.test(next))
}

/** 拼接两行：只有「英文/数字挨着英文/数字」才补空格，中文一律直接连 */
function joinTwo(a: string, b: string): string {
  // 英文断词：`inter-\nface` → `interface`
  if (a.endsWith('-') && /^[a-z]/.test(b)) return a.slice(0, -1) + b
  const aTail = /[A-Za-z0-9]$/.test(a)
  const bHead = /^[A-Za-z0-9]/.test(b)
  // 中文+数字（`带宽为` + `20Mb/s`）不补空格；英文+英文（`100Mb/s` + `分组`）补一个
  return aTail ? `${a} ${b}` : a + b
}

/**
 * 合并硬换行。空行代表「真的分段」，但**只在前一句已经说完时**才保留——
 * PDF 的行间距也会产生空行（`…分组头开销和\n\n分组拆装时问`），那不是分段。
 *
 * 幂等：合并后的行都不再满足 `isHardWrap`，跑第二遍不会再变。
 */
export function joinHardWraps(input: string): string {
  const out: string[] = []
  let pendingBlank = false
  for (const raw of input.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      pendingBlank = true
      continue
    }
    const prev = out[out.length - 1]
    if (prev && prev !== '' && isHardWrap(prev, line)) {
      out[out.length - 1] = joinTwo(prev, line)
      pendingBlank = false
      continue
    }
    if (pendingBlank && out.length > 0) out.push('')
    out.push(line)
    pendingBlank = false
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

/**
 * 删掉题干末尾的图注残片。
 *
 * 真实语料里的样子：`…关系是（）。` 后面跟着 `10Mb/s100Mb/s1000Mb/s` / `R2` / `H2`，
 * 或者 `H2路由器H2` + `电路交换报文交换和分组交换`。那是 OCR 把插图里的标注当正文抓了。
 *
 * 三条同时满足才删，缺一条就整段不动：
 *   1. 位于题干**最后一个 `（）` 之后**——括号是题干的结束标记，后面本该什么都没有；
 *   2. 不超过 4 行，每行 ≤24 字且不含中文句读（有句读就是正文）；
 *   3. 至少一行带 ASCII 字母数字（`H2`、`10Mb/s`），或者只有一行且 ≤4 字（`时间`）。
 *
 * 为什么敢删：被吞掉的选择项会以 `A.` 开头，第 3 条同时排除「以选项标记开头的行」——
 * `…是（）。\nA. 电路交换` 这种绝不会被当成图注。
 */
export function stripFigureTail(input: string): string {
  const lines = input.split('\n')
  if (lines.length < 2) return input
  let endLine = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/[（(]\s*[）)]/.test(lines[i] ?? '')) {
      endLine = i
      break
    }
  }
  if (endLine < 0) return input
  const tail = lines.slice(endLine + 1).map((l) => l.trim())
  if (tail.length === 0 || tail.length > 4) return input
  // 以选项标记开头的行是正文，不是图注
  if (tail.some((t) => /^[A-H]\s*[.．、。]/.test(t))) return input
  if (!tail.every((t) => t.length > 0 && t.length <= 24 && !CJK_PUNCT.test(t))) return input
  const hasAscii = tail.some((t) => /[A-Za-z0-9]/.test(t))
  const loneShort = tail.length === 1 && (tail[0] ?? '').length <= 4
  if (!hasAscii && !loneShort) return input
  return lines.slice(0, endLine + 1).join('\n').trim()
}

/**
 * 括号配对归一：`（)` / `( ）` 这类混用统一成全角。
 *
 * 只改「一端全角、一端半角」的组合；两边都是半角的（`(1M=10%)`、`(Switch)`）不动——
 * 那是原文的英文括号，改了反而错。
 */
export function fixBrackets(input: string): string {
  return input
    .replace(/（([^（）()]*)\)/g, '（$1）')
    .replace(/\(([^（）()]*）)/g, '（$1）')
    .replace(/（\s*）/g, '（）')
}

/** 零宽字符、不换行空格、行尾空白 */
export function tidySpaces(input: string): string {
  return input
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u00a0\u3000]/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+$/gm, '')
}

/**
 * 「页码 | 书名」型页眉：`10 | 2027年计算机网络考研复习指导`。
 *
 * 视觉提示词里写的是「页眉、页脚、水印、页码照实转录」——这是对的，
 * 转录阶段不该替下游决定什么该丢。但这条页眉**没有句末标点**，
 * 于是被 `joinHardWraps` 当成硬换行粘到上一行末尾，直接后果是
 * 某个选项变成 `…只需要进行一次 10 | 2027年计算机网络考研复习指导`（实测第 07 题）。
 *
 * 判据只认「数字 + 竖线 + 短标题」，且竖线两侧要有空白：
 * 正文里的 `|x|`、`A|B` 都不匹配。切完若剩不下东西就整行保留——
 * 宁可留一条页眉，也不要把一行正文删成空串。
 */
const CHROME_LINE = /^\d{1,3}\s*[|｜]\s*(\S[^\n|｜]{0,40})$/
const CHROME_TAIL = /\s+\d{1,3}\s*[|｜]\s*\S[^\n|｜]{0,40}$/

/** 标题部分至少这么长才算页眉；`1|答` 这种短串是正文，不是页眉 */
const CHROME_MIN_TITLE = 4

/** 切完至少剩这么长才算「正文粘了尾巴」，否则整行保留 */
const CHROME_MIN_KEEP = 6

export function stripPageChrome(input: string): string {
  return input
    .split(/\r?\n/)
    .filter((line) => {
      const m = line.trim().match(CHROME_LINE)
      if (!m) return true
      return (m[1] ?? '').trim().length < CHROME_MIN_TITLE
    })
    .map((line) => {
      if (!CHROME_TAIL.test(line)) return line
      const kept = line.replace(CHROME_TAIL, '')
      return kept.trim().length >= CHROME_MIN_KEEP ? kept : line
    })
    .join('\n')
}


/**
 * 剥掉 Markdown 的强调与标题标记。
 *
 * 视觉模型的输出是 Markdown（题号写成 `**04.**`、分组写成 `**一、单项选择题**`），
 * 而 `parseSheet` 的题号正则要求行首就是数字——不剥的话整节切成 0 题。
 * **只剥不影响语义的标记**：列表符号 `-` / `*` 不碰（题干里真会出现）。
 */
export function stripMarkdownMarks(input: string): string {
  return input
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/^#{1,6}[ \t]+/gm, '')
}

/**
 * 题干：去尾部图注 → 合并硬换行 → 括号/空白归一。
 *
 * **剥图注必须在合并之前**：`10Mb/s100Mb/s1000Mb/s` / `R2` / `H2` 三行如果先合并，
 * 就变成一行普通文本，再也认不出是插图标注了（实测就这么漏过一次）。
 */
export function normalizeStem(input: string): string {
  const tidy = stripPageChrome(tidySpaces(input))
  return fixBrackets(joinHardWraps(stripFigureTail(tidy))).trim()
}

/** 解析/解答：只做换行与空白归一，**不删任何行**（解析里没有图注） */
export function normalizeProse(input: string): string {
  return fixBrackets(joinHardWraps(stripPageChrome(tidySpaces(input)))).trim()
}

/** 单个选项：已经是一行了，只收拾空白与括号 */
export function normalizeOption(input: string): string {
  return fixBrackets(stripPageChrome(tidySpaces(input))).replace(/\s+/g, ' ').trim()
}
