// 文本层体检：决定这份 PDF 该走哪条解析路线（docs/15 §十七）
//
// 为什么要把这件事自动化：人工判断的代价是「每次换一批 PDF 都要重新认一遍」，
// 而判断依据全是可计算的字符分布。三种故障的地层分布在真题库上量出来是这样的
// （每页数千字符的样本，2026-10-27 实测 70 份卷子）：
//
//   类型                      控制字符 汉字占比 异常字符 页均字符
//   正常文本层                 0%      25–43%   1–2%    180–370
//   字体缺 ToUnicode（乱码）  1.5–5%   0%       9–20%   600–1100
//   纯扫描（无文本层）         0       0        0       0
//
// 第三条和第二条的分界线很干净：乱码页同时具备「有控制字符」和「一个汉字都没有」；
// 正常页两条都不占。所以规则只用这两个判据，不引入需要调参的模糊阈值。

import type { OcrEngine, OcrMode } from './parse.js'

/** 低于此长度不予体检（样本太短，任何比例都不稳定），交回长度规则处理。 */
export const MIN_DIAGNOSE_CHARS = 40

/** 控制字符占比超过此值判乱码。实测正常页 0%、乱码页 1.5–5.4%，取 1% 留一倍余量。 */
export const MOJIBAKE_CTRL_RATIO = 0.01

/** 「异常字符」占比门槛：既非汉字/中文标点、也非 ASCII 的字符（如 `¶` `Ò` `‰` `ž`）。 */
export const MOJIBAKE_WEIRD_RATIO = 0.06

/** 汉字占比低于此值说明「中文丢了」——配合异常字符超标才是乱码，单独不成立。 */
export const MOJIBAKE_HAN_RATIO = 0.05

/**
 * 文档级「扫描件」门槛：过半页面拿不到文本层，整份就按扫描件处理。
 *
 * 为什么需要文档级比例：单页判据只看「这一页够不够长」，于是**一页标题就能把整份文档
 * 判成可读**。真题库实测第四届（每页 45/5/5 字）和第五届（29/5/12 字）是同一类扫描卷，
 * 却因为标题页差 16 个字，一个走 rapidocr、一个走视觉——rapidocr 的上下标必错，
 * 这一字之差直接决定题目能不能用。
 */
export const SPARSE_PAGE_RATIO = 0.5

export type LayerVerdict =
  /** 文本层可信，直接用 */
  | 'usable'
  /** 字符没能从 glyph 映射回 Unicode（字体缺 ToUnicode），必须重看图 */
  | 'mojibake'
  /** 字符太少，视作无文本层（可能是扫描页或纯图片封面） */
  | 'too_sparse'

export interface LayerPageDiag {
  page: number
  length: number
  verdict: LayerVerdict
  metrics: {
    /** C0/C1 控制字符（\x00–\x1F、\x7F；换行/制表不算） */
    ctrl: number
    /** U+FFFD 替换字符 */
    replacement: number
    /** 汉字占比 */
    han: number
    /** 异常字符占比（非汉字、非 ASCII、非中文标点） */
    weird: number
  }
  reason?: string
}

export interface LayerDiag {
  /** 全文档的走向：只要有一页乱码，这份文档就得走修复路线 */
  verdict: LayerVerdict
  pages: LayerPageDiag[]
  /** 需要重看图的页码 */
  restorePages: number[]
  reason: string
}

function isHan(code: number): boolean {
  return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)
}

function isCjkPunct(code: number): boolean {
  return (code >= 0x3000 && code <= 0x303f) || (code >= 0xff01 && code <= 0xff60)
}

/**
 * 体检单页文本。
 *
 * 判据里故意**没有**「低于 N 字符算坏」——那是调用方的长度规则（SCAN_PAGE_CHAR_THRESHOLD）
 * 已经在管的事，两处各判一次就会打架。这里只回答「这页的字能不能读」。
 */
export function diagnosePageText(page: number, text: string): LayerPageDiag {
  const chars = Array.from(text ?? '')
  const n = chars.length
  const metrics = { ctrl: 0, replacement: 0, han: 0, weird: 0 }

  for (const ch of chars) {
    const code = ch.codePointAt(0) as number
    if (code === 0xfffd) metrics.replacement++
    else if (code < 0x20 || code === 0x7f) {
      if (ch !== '\n' && ch !== '\r' && ch !== '\t') metrics.ctrl++
    } else if (isHan(code)) metrics.han++
    else if (ch.charCodeAt(0) < 0x80) {
      // ASCII：正常内容
    } else if (isCjkPunct(code)) {
      // 中文标点：正常内容
    } else metrics.weird++
  }

  const base: LayerPageDiag = { page, length: n, verdict: 'usable', metrics: { ...metrics } }
  if (n === 0 || n < MIN_DIAGNOSE_CHARS) {
    return { ...base, verdict: 'too_sparse', reason: `只有 ${n} 字符，不足以判定字是否可读` }
  }

  const ctrlRatio = metrics.ctrl / n
  const weirdRatio = metrics.weird / n
  const hanRatio = metrics.han / n
  const replacementRatio = metrics.replacement / n

  if (ctrlRatio >= MOJIBAKE_CTRL_RATIO || replacementRatio > 0) {
    return {
      ...base,
      verdict: 'mojibake',
      reason: `控制字符/替换字符占比 ${(Math.max(ctrlRatio, replacementRatio) * 100).toFixed(2)}%（≥ ${(
        MOJIBAKE_CTRL_RATIO * 100
      ).toFixed(0)}%）：字体缺 ToUnicode，字符编号没映射回 Unicode`,
    }
  }
  if (hanRatio < MOJIBAKE_HAN_RATIO && weirdRatio >= MOJIBAKE_WEIRD_RATIO) {
    return {
      ...base,
      verdict: 'mojibake',
      reason: `汉字占比 ${(hanRatio * 100).toFixed(1)}%（< 5%）且异常字符 ${(weirdRatio * 100).toFixed(
        1,
      )}%（≥ 6%）：字被映射成拉丁符号区，同上`,
    }
  }
  return base
}

/** 体检整份文档：只要有一页乱码，这份文档就得走修复路线。 */
export function diagnoseTextLayer(pages: Array<{ page: number; text: string }>): LayerDiag {
  const diags = pages.map((p) => diagnosePageText(p.page, p.text))
  const mojibake = diags.filter((d) => d.verdict === 'mojibake')
  const restorePages = diags.filter((d) => d.verdict !== 'usable').map((d) => d.page)

  if (mojibake.length > 0) {
    return {
      verdict: 'mojibake',
      pages: diags,
      restorePages,
      reason: `第 ${mojibake.map((d) => d.page).join(', ')} 页 text layer 不可读（${mojibake[0]?.reason ?? ''}）`,
    }
  }
  // 过半页面没文本层：整份按扫描件处理，不许一页标题把它救回来
  const thin = diags.filter((d) => d.verdict === 'too_sparse').length
  if (diags.length > 0 && thin / diags.length >= SPARSE_PAGE_RATIO) {
    return {
      verdict: 'too_sparse',
      pages: diags,
      restorePages,
      reason:
        `${diags.length} 页里 ${thin} 页没拿到可用文本层（${((thin / diags.length) * 100).toFixed(0)}% ≥ ` +
        `${(SPARSE_PAGE_RATIO * 100).toFixed(0)}%）：实质上是扫描件`,
    }
  }
  return { verdict: 'usable', pages: diags, restorePages, reason: '文本层可读' }
}

export interface RouteDecision {
  ocr: OcrMode
  engine: OcrEngine
  /** 为什么这么选（人要在日志里看懂，否则又得问「为什么这次这么慢」） */
  reason: string
  /** true = 这次是代码替用户做的决定（显式传了参数时为 false） */
  inferred: boolean
}

/**
 * 由体检结果推荐解析路线。
 *
 * 三条原则：
 * - **乱码必须看图**：本地 OCR 也是读图，但 rapidocr 对数学 pdf 的上下标必错，只有视觉转写能用。
 * - **无文本层**：material 用 rapidocr（便宜 10 倍）；paper（考题）直接用视觉，因为公式是主体。
 * - **可读**：保留 auto + rapidocr 兜底；真出问题了由下游的 prerequisites 复核率兜底升级（见 shouldEscalateToVision）。
 *
 * 用户显式指定了 `--ocr` / `--ocr-engine` 时**完全不动**：推荐只能覆盖缺省值，
 * 不能反过来推翻人写进命令行的东西——那样用户会连自己在跑什么路线都不知道。
 */
export function recommendRoute(
  diag: LayerDiag,
  opts: { pinnedOcr?: OcrMode; pinnedEngine?: OcrEngine; kind?: 'paper' | 'material' } = {},
): RouteDecision {
  const kind = opts.kind ?? 'paper'

  if (diag.verdict === 'mojibake') {
    return {
      ocr: opts.pinnedOcr ?? 'force',
      engine: opts.pinnedEngine ?? 'vision',
      reason: `${diag.reason} → 强制视觉转写`,
      inferred: opts.pinnedOcr === undefined || opts.pinnedEngine === undefined,
    }
  }
  if (diag.verdict === 'too_sparse') {
    return {
      ocr: opts.pinnedOcr ?? 'auto',
      engine: opts.pinnedEngine ?? (kind === 'paper' ? 'vision' : 'rapidocr'),
      reason:
        `${diag.reason} → ${
          (opts.pinnedEngine ?? (kind === 'paper' ? 'vision' : 'rapidocr')) === 'vision' ? '视觉转写' : 'OCR'
        }（${kind === 'paper' ? '考题含大量公式，本地 OCR 上下标必错' : '普通材料，本地 OCR 足够'}）`,
      inferred: opts.pinnedOcr === undefined || opts.pinnedEngine === undefined,
    }
  }
  return {
    ocr: opts.pinnedOcr ?? 'auto',
    engine: opts.pinnedEngine ?? 'rapidocr',
    reason: diag.reason,
    inferred: false,
  }
}

/**
 * 抽题之后的升级判据（兜住「体检判不出」的那类故障）。
 *
 * 有一类 PDF 的文本层**是 OCR 产物但字符分布完全正常**——中文看得懂，只是数学符号
 * 被替成了形近字（`√(1-x-y)` 变成 `盯`、`∫₀²` 变成 `rr-`）。它在字符级体检里和健康文本层
 * 没有区别，只有模型抽完题才暴露：题干里的公式全是猜的，于是大量题被打成 `pending`。
 *
 * 所以留一道下游闸门：待复核率过高就说明这一趟的文本层不可信，换视觉重跑。
 */
export function shouldEscalateToVision(
  questions: Array<{ needs_review?: boolean }>,
  opts: { threshold?: number; minQuestions?: number } = {},
): { escalate: boolean; reason: string } {
  const threshold = opts.threshold ?? 0.5
  const minQuestions = opts.minQuestions ?? 2
  const total = questions.length
  if (total < minQuestions) return { escalate: false, reason: `题数 ${total} < ${minQuestions}，样本太小不判` }

  const pending = questions.filter((q) => q.needs_review).length
  const ratio = pending / total
  if (pending > 0 && ratio >= threshold) {
    return {
      escalate: true,
      reason: `${pending}/${total} 道题待人工复核（${(ratio * 100).toFixed(0)}% ≥ ${(
        threshold * 100
      ).toFixed(0)}%）：文本层的公式多半是猜的，换视觉重跑`,
    }
  }
  return { escalate: false, reason: `待复核 ${pending}/${total}，未过 ${(threshold * 100).toFixed(0)}% 线` }
}

/**
 * 抽题**交白卷**时的升级判据（兜住上面那条闸门的另一侧）。
 *
 * 文本层烂到模型连题干都认不出来时，它交回的不是空数组，而是一条 `content` 为空的
 * 占位条目，真正的信息被塞进 `issues`：「原文为严重 OCR 乱码，题干、题号及题目边界
 * 均无法可靠识别」。归一阶段把这种条目丢掉是对的（不该把占位符当题落库）——
 * 但丢完之后整份文件就变成 0 题，而 0 题恰好**绕过** `shouldEscalateToVision`：
 * 那条闸门要「有题」才算得出待复核比例。
 *
 * 结果就是这类文件永远停在「一份题都没抽出来」，从不进入视觉路线：第 10 届非数学类
 * 答案解析实测如此——2514 字 / 5 页，文本层看着够长，其实全是 OCR 碎片。
 */
export function shouldEscalateOnEmpty(opts: {
  engine: OcrEngine
}): { escalate: boolean; reason: string } {
  if (opts.engine === 'vision') {
    return {
      escalate: false,
      reason: '已经在用视觉了：再交白卷就不是分辨率问题（可能是图本身没内容），重跑没有意义',
    }
  }
  return {
    escalate: true,
    reason: '抽题交白卷：模型连题干都认不出来，多半是文本层烂到 OCR 都读不出，换视觉重解析这一份文件',
  }
}
