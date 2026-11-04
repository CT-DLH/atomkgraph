// LLM 返回的 JSON 常常是坏的。这里放「机械修复 + 截断救回」两个纯函数，
// 拆解（知识点）与抽取（题目）共用——两处的失败形态完全一样，不该写两份。

/**
 * 机械修复：模型常见的坏法。
 *   1. 裹代码围栏 ```json
 *   2. 前后夹带解释文字（「好的，这是我拆的结果：」）
 *   3. 末尾多一个逗号
 *   4. **字符串内的非法/歧义转义**——见下面的 fixInvalidEscapes，这是数学内容最高频的一种
 * 全部只改形式、不改语义；修完仍解析不了交给调用方处理。
 */
export function repairJsonText(raw: string): string {
  let s = (raw ?? '').trim()
  s = s.replace(/^```(?:json|JSON)?\s*/i, '').replace(/```\s*$/i, '').trim()
  const first = s.indexOf('{')
  const last = s.lastIndexOf('}')
  if (first >= 0 && last > first) s = s.slice(first, last + 1)
  // 顺序要紧：先修转义再删尾随逗号，否则字符串里的 `,}` 会被误删
  s = fixInvalidEscapes(s)
  s = s.replace(/,\s*([}\]])/g, '$1')
  return s
}

/**
 * 把 JSON **字符串内部**的非法/歧义转义修好。
 *
 * 为什么必须有这一步（2026-10-27 实测）：模型写数学公式时会直接写 `\le`、`\int`、`\frac`，
 * 而 JSON 字符串里 `\l` 是非法转义 → `Bad escaped character in JSON at position 61`，整段报废。
 * 更阴的是 `\frac` 的 `\f`、`\theta` 的 `\t`、`\rightarrow` 的 `\r` 都是**合法** JSON 转义，
 * 会被静默解析成换页/制表/回车控制字符——不报错，但公式已经被悄悄改掉了。
 *
 * 所以规则是：字符串内只保留 `\\` `\"` `\/` 和 `\uXXXX` 四种合法写法，
 * 其余一律把反斜杠加倍（模型本意是 LaTeX 命令，不是控制字符）。
 */
/**
 * `\n` 开头的 LaTeX 命令。**只有这些要加倍**，其余 `\n` 是 Markdown 换行，必须原样保留。
 *
 * 为什么单独处理 `\n`（2026-10-28 实测）：早先「除 \\ \" \/ \u 之外一律加倍」的规则把
 * 整篇知识点的换行全变成字面 `\n`，8 个节点无幸免——正文渲染出来是一整行长字符串。
 * 但反过来一律保留也不行：`\nabla` 会被 JSON 解析成真换行，公式从中间断开。
 * 所以按「后面跟的字母串是不是已知命令」判，其余 `\b \f \t \r` 仍然一律加倍
 * （正文里不会出现真的退格/换页/制表/回车，而 `\theta \frac \beta \rho` 天天出现）。
 */
const LATEX_N_COMMAND =
  /^(?:eq|abla|ewline|ot|onumber|olimits|u(?![a-z])|leq|less|mid|parallel|shortmid|subseteq|supseteq|vdash)/

export function fixInvalidEscapes(s: string): string {
  let out = ''
  let i = 0
  let inStr = false
  while (i < s.length) {
    const c = s[i]!
    if (!inStr) {
      out += c
      if (c === '"') inStr = true
      i++
      continue
    }
    if (c === '"') {
      inStr = false
      out += c
      i++
      continue
    }
    if (c === '\\') {
      const n = s[i + 1]
      // 已经是合法转义：原样保留（避免 \\ → \\\\ 越修越坏）
      if (n === '\\' || n === '"' || n === '/') {
        out += c + n
        i += 2
        continue
      }
      // \uXXXX 是合法 unicode 转义，必须整段保留
      if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += s.slice(i, i + 6)
        i += 6
        continue
      }
      // `\n` 是唯一有二义性的转义：既是 Markdown 换行，也可能是 \neq/\nabla/\nu 的开头。
      if (n === 'n' && !LATEX_N_COMMAND.test(s.slice(i + 2, i + 12))) {
        out += '\\n'
        i += 2
        continue
      }
      // 其余（含 \b \f \t \r ——它们在 JSON 里合法但会被当成控制字符，语义是错的）一律加倍
      out += '\\\\'
      i++
      continue
    }
    out += c
    i++
  }
  return out
}

/**
 * 从被截断的 JSON 里救回完整的对象：按花括号平衡扫描，
 * 正确处理字符串内的 `{}` 与转义（否则 `集合 {x|x>0}` 这类内容会算错层级）。
 *
 * 存在理由：finish_reason=length 时输出是残片，直接 JSON.parse 必失败，
 * 但残片里往往已有若干个写完整的对象——丢掉等于整段白跑（R30 实测 286s 后才炸）。
 */
export function salvageJsonObjects<T = Record<string, unknown>>(text: string): T[] {
  const arrStart = text.indexOf('[')
  if (arrStart < 0) return []
  const out: T[] = []
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false

  for (let i = arrStart; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      inStr = true
      continue
    }
    if (c === '{') {
      if (depth === 0) start = i
      depth++
      continue
    }
    if (c === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        const piece = text.slice(start, i + 1)
        try {
          out.push(JSON.parse(piece) as T)
        } catch {
          // 半个对象，跳过
        }
        start = -1
      }
      continue
    }
  }
  return out
}
