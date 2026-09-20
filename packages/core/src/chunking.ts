// Markdown 感知分块（Phase 4 增强，参考 atomic 的 chunking.rs）
// 目的：把知识点内容切成适合 embedding 的块——整块 embed 会让长文本语义被平均化，检索命中率低。
// 策略：按 Markdown 块（标题/代码块/文本）解析；代码块保持完整；目标/最大/重叠字符数控制。
// 纯函数、零依赖，便于测试。

export interface ChunkOptions {
  target?: number
  max?: number
  overlap?: number
  min?: number
}

const DEFAULTS: Required<ChunkOptions> = { target: 600, max: 1200, overlap: 80, min: 100 }

type BlockType = 'code' | 'header' | 'text'
interface Block {
  type: BlockType
  content: string
}

/** 解析 Markdown 为块：代码围栏整体成块，标题行独立成块，其余归文本。 */
export function parseBlocks(md: string): Block[] {
  const lines = md.split('\n')
  const blocks: Block[] = []
  let buf: string[] = []
  let inCode = false
  let codeBuf: string[] = []

  const flushText = () => {
    const t = buf.join('\n').trim()
    if (t) blocks.push({ type: 'text', content: t })
    buf = []
  }

  for (const line of lines) {
    const isFence = /^\s*(```|~~~)/.test(line)
    if (isFence && !inCode) {
      flushText()
      inCode = true
      codeBuf = [line]
      continue
    }
    if (isFence && inCode) {
      codeBuf.push(line)
      blocks.push({ type: 'code', content: codeBuf.join('\n') })
      inCode = false
      codeBuf = []
      continue
    }
    if (inCode) {
      codeBuf.push(line)
      continue
    }
    if (/^#{1,6}\s/.test(line)) {
      flushText()
      blocks.push({ type: 'header', content: line.trim() })
      continue
    }
    buf.push(line)
  }
  if (inCode && codeBuf.length) blocks.push({ type: 'code', content: codeBuf.join('\n') })
  flushText()
  return blocks
}

/** 超长文本按句子边界切；单句仍超限则硬切。 */
function splitBySentence(text: string, max: number): string[] {
  const sentences = text.split(/(?<=[。．.!?！？\n])/)
  const out: string[] = []
  let cur = ''
  for (const s of sentences) {
    if (cur.length + s.length > max && cur) {
      out.push(cur)
      cur = ''
    }
    if (s.length > max) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
      for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max))
    } else {
      cur += s
    }
  }
  if (cur) out.push(cur)
  return out
}

function head(text: string, n: number): string {
  return text.length <= n ? text : text.slice(0, n)
}

/** 把 Markdown 内容切分为 embedding 块（已应用重叠）。 */
export function chunkContent(md: string, opts: ChunkOptions = {}): string[] {
  const o = { ...DEFAULTS, ...opts }
  const content = (md ?? '').trim()
  if (!content) return []

  const blocks = parseBlocks(content)
  const chunks: string[] = []
  let cur = ''

  const pushCur = () => {
    if (cur.trim()) chunks.push(cur.trim())
    cur = ''
  }

  for (const b of blocks) {
    if (b.type === 'code') {
      pushCur()
      if (b.content.length <= o.max) {
        chunks.push(b.content)
      } else {
        const lines = b.content.split('\n')
        let piece = ''
        for (const ln of lines) {
          if (piece.length + ln.length + 1 > o.max && piece) {
            chunks.push(piece)
            piece = ''
          }
          piece += (piece ? '\n' : '') + ln
        }
        if (piece) chunks.push(piece)
      }
      continue
    }

    if (b.type === 'header') {
      if (cur.length >= o.min) pushCur()
      cur += (cur ? '\n' : '') + b.content
      continue
    }

    if (cur.length + b.content.length + 1 <= o.target) {
      cur += (cur ? '\n\n' : '') + b.content
    } else {
      if (b.content.length > o.max) {
        pushCur()
        for (const sub of splitBySentence(b.content, o.target)) chunks.push(sub)
      } else {
        pushCur()
        cur = b.content
      }
    }
  }
  pushCur()

  if (o.overlap > 0 && chunks.length > 1) {
    for (let i = 0; i < chunks.length - 1; i++) {
      chunks[i] = chunks[i]! + '\n' + head(chunks[i + 1]!, o.overlap)
    }
  }
  return chunks
}
