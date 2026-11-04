// L1 切分（docs/15 §五）：ParsedDocument → Segment[]
//
// 两种模式：
//   paper（试卷）：**按字数分块，不认题号**。题号格式（阿拉伯数字 / 中文数字 / 括号小题）
//                  是「理解」任务，交给 L2 的模型识别；这里只负责把文本切成能塞进一次
//                  LLM 调用的大小。一块可能含多题，也可能把一道题切成两半（靠 overlap 缓解）。
//   material（讲义）：按 Markdown 标题层级切；无标题时回落 chunkContent。
//
// 约定：题号 / 标题取自原文、原样保留，不重排；单块超 4000 字标 oversize。

import { chunkContent } from '../chunking.js'
import type { ParsedDocument } from './parse.js'

export type SegmentMode = 'paper' | 'material'

export interface Segment {
  index: number
  kind: 'question' | 'chapter'
  /** 块标识（`块1`）/ 讲义标题。paper 模式下**不是题号**，题号由 L2 的模型认。 */
  label?: string
  /**
   * 原卷题号。**只有 L1.5 结构层（layout.ts）产出的一题一段才有**：
   * 那时切点已经由行号确定，题号是已知事实而不是模型猜的。
   * 有它时抽题提示词会改成「只产出这一题」，避免模型把一题拆成两题。
   */
  questionNo?: string
  page_from: number
  page_to: number
  text: string
  /** 超过单次 LLM 处理上限，抽取时提示「可能截断」 */
  oversize?: boolean
}

/** 单段超过这个字数就标 oversize（不切，交给上层决定怎么处理）。 */
const OVERSIZE_CHARS = 4000

/**
 * 试卷分块参数：**只认字数，不认题号**。
 *
 * 这里原本有一版 60 行的题号正则（阿拉伯数字 / 中文数字 / 递增闸门 / 括号 lookahead），
 * 每换一种卷子就得补一条，补不完：
 *   `一、` 能认而 `二、(` 不能（lookahead 把 ASCII 括号挡了）；
 *   OCR 把题号挤到行中间（`anxn,9. 设数列…`）要放宽前导；
 *   中文数字题号要额外写一套 cnToNum 才能比较「递增」。
 * 题号长什么样本来就是理解问题，交给 L2 的模型认；这里只要不把一道题切成两半。
 *
 * target 2600 + overlap 300 ≈ 单块上限 2900，离 oversize（4000）还有余量，
 * 不会因为拼接重叠区把正常块误标成 oversize。一份 4 页竞赛卷 ≈ 3000 字 → 恰好 1 块，
 * 等价于「零切分，整份丢给模型」。
 */
const PAPER_CHUNK = { target: 2600, max: 3500, overlap: 300 } as const

const PAGE_MARK_RE = /^<!--\s*page\s+(\d+)\s*-->\s*$/
/** 小于此长度的块不当独立分段：实测 5 页答案卷末尾切出 20 字的水印碎片，单独发一次模型调用纯属浪费。 */
export const MIN_PAPER_SEGMENT_CHARS = 120
/** 页标记是切分/定位用的，不是题目内容——落进题干会变成一行 HTML 注释。 */
const PAGE_MARK_GLOBAL_RE = /^<!--\s*page\s+\d+\s*-->\s*$/gm

function finish(
  draft: { label?: string; lines: string[]; pageFrom: number; pageTo: number },
  index: number,
  kind: Segment['kind'],
): Segment {
  const text = draft.lines.join('\n').trim()
  return {
    index,
    kind,
    ...(draft.label ? { label: draft.label } : {}),
    page_from: draft.pageFrom,
    page_to: draft.pageTo,
    text,
    ...(text.length > OVERSIZE_CHARS ? { oversize: true } : {}),
  }
}

/** 从块文本里取页码范围。块里一个页标记都没有（无分页文档）时回落到 fallback。 */
function pageRangeOf(text: string, fallback = 1): { from: number; to: number } {
  let from = 0
  let to = 0
  for (const line of text.split('\n')) {
    const m = line.match(PAGE_MARK_RE)
    if (!m) continue
    const n = Number(m[1])
    if (!from) from = n
    to = n
  }
  return from ? { from, to } : { from: fallback, to: fallback }
}

function segmentPaper(doc: ParsedDocument): Segment[] {
  const chunks = chunkContent(doc.markdown, PAPER_CHUNK)
  const segs: Segment[] = []

  // 页标记只出现在每一页的开头那一行，而块是按字数切的——切完往往整块里一个页标记都没有。
  // 这时必须沿用「上一块结束的页」，而不是回落到第 1 页。
  // 踩过：7 页的卷子，末尾那块被标成 p1-1，溯源信息直接废掉，而且看起来完全正常。
  let carryPage = 1
  for (const raw of chunks) {
    // 先取页码再剥标记：块内的页标记是唯一能定位回原文位置的信息
    const { from, to } = pageRangeOf(raw, carryPage)
    carryPage = to
    const text = raw.replace(PAGE_MARK_GLOBAL_RE, '').replace(/\n{3,}/g, '\n\n').trim()
    if (!text) continue

    // 碎片块（页脚水印、孤立页码）合并进上一块，别为它单独发一次模型调用。
    // 合不进去（会让上一块过大）才保留——宁可多一次调用，也不能丢内容。
    const prev = segs[segs.length - 1]
    if (prev && text.length < MIN_PAPER_SEGMENT_CHARS && prev.text.length + text.length <= PAPER_CHUNK.max) {
      prev.text = `${prev.text}\n${text}`
      prev.page_to = Math.max(prev.page_to, to)
      continue
    }

    segs.push({
      index: segs.length,
      kind: 'question',
      // label 不再是题号——只用于在 issue / source_detail 里指认「第几块」。
      // 一块里可能有 8~12 道题，真实题号由 L2 的模型从正文里认。
      label: `块${segs.length + 1}`,
      page_from: from,
      page_to: to,
      text,
      ...(text.length > OVERSIZE_CHARS ? { oversize: true } : {}),
    })
  }
  return segs
}

function segmentMaterial(doc: ParsedDocument): Segment[] {
  const lines = doc.markdown.split('\n')
  const segs: Segment[] = []
  let page = 1
  let cur: { label?: string; lines: string[]; pageFrom: number; pageTo: number } | null = null
  let hasHeader = false

  for (const line of lines) {
    const pm = line.match(PAGE_MARK_RE)
    if (pm) {
      page = Number(pm[1])
      continue
    }
    const hm = line.match(/^(#{1,6})\s+(.+?)\s*$/)
    if (hm) {
      hasHeader = true
      if (cur) segs.push(finish(cur, segs.length, 'chapter'))
      cur = { label: hm[2], lines: [line], pageFrom: page, pageTo: page }
      continue
    }
    if (cur) {
      cur.lines.push(line)
      cur.pageTo = page
    }
  }
  if (cur) segs.push(finish(cur, segs.length, 'chapter'))

  // 没有 Markdown 标题（纯文本讲义）：按字数分块，保证每段能塞进一次 LLM 调用
  if (!hasHeader) {
    const chunks = chunkContent(doc.markdown, { target: 1200, max: 1800, overlap: 0 })
    return chunks.map((text, i) => ({
      index: i,
      kind: 'chapter' as const,
      page_from: 1,
      page_to: doc.pages.length,
      text,
      ...(text.length > OVERSIZE_CHARS ? { oversize: true } : {}),
    }))
  }
  return segs
}

export function segmentDocument(doc: ParsedDocument, mode: SegmentMode = 'paper'): Segment[] {
  return mode === 'material' ? segmentMaterial(doc) : segmentPaper(doc)
}
