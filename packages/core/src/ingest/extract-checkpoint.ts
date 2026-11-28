// 抽取检查点：每抽完一节立刻落盘，进程崩了/超时/429 也只丢当前那一节。
//
// 解决的具体问题：全章 33 节串行抽取约 20 分钟，中途任一节超时、被限频、JSON 坏掉，
// 这一节就缺了；而按下 Ctrl-C、断网、机器休眠则**整章白跑**。以前只能整章重来，
// 而「重来」的成本正是最不能接受的部分。
//
// 为什么增量落在**抽取结果**而不是直接写库：
//   落库要走一次全局合并计划（结构匹配 + 标题对齐 + 语义对回），语义对回还得把整棵
//   子树 embedding 一遍（实测 343 节点约 3 分钟）。按节落库会把这次开销乘以节数
//   （33 节 ≈ 100 分钟），比丢掉重跑还贵。所以这里只存「每节抽出了什么」，
//   落库仍然一次做完——那一步是纯 SQL，几十毫秒。
//
// 失效条件写进 key，不靠人记得删文件：正文、提示词版本、整形开关任何一项变了，
// 该节的 key 就跟着变，自然不命中。「改了 prompt 还拿到旧结果」不会发生——
// 前提是改 prompt 时同步 bump `EXTRACT_PROMPT_VERSION`（见 extract-knowledge.ts）。
//
// 文件按**源身份**命名（不按正文内容）：详见 `sourceCheckpointKey`。这是「按节内容」的关键——
// 改一处正文只让那一节的 key（见 extract-knowledge.ts 的 `sectionCacheKey`）变，
// 其余没动过的节继续命中旧结果，而不是整章重抽。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SplitNode } from '../services/import-service.js'

/** 检查点文件自身的格式版本：结构变了就 +1，老文件直接当没有。 */
const FILE_VERSION = 1

export interface SectionSnapshot {
  /** 与 `planUnifiedIngest` 的 `extracted` 同构：原子点 + 容器导读 */
  nodes: SplitNode[]
  guide?: string
  /** 下面几项只用于排查与展示，不参与复用判断 */
  ms?: number
  warnings?: string[]
  shape?: { collapsed: string[]; groups: string[]; skipped: boolean }
}

interface CheckpointFile {
  version: number
  /** 文档身份（内容 hash），用于人眼核对「这个检查点是哪份材料的」 */
  doc: string
  saved_at: string
  sections: Record<string, SectionSnapshot>
  guides: Record<string, string>
}

/** 稳定的短 hash：key 里带正文，太长会把文件名撑爆。 */
function sha(text: string): string {
  return createHash('sha1').update(text).digest('hex')
}

/**
 * 稳定的「源身份」：按**源文件位置**算（不按正文内容），用作检查点文件名。
 *
 * 为什么不是正文 hash：以前按整份 md 内容命名，清洗（v4）改一处正文，整份 md 的
 * 内容 hash 就全变，文件名跟着变 → 旧检查点文件被孤立、33 节里有 32 节没动也得重抽。
 *
 * 改成按源路径命名后，文件名稳定存在；**真正决定某节要不要重抽的是
 * `sectionCacheKey`/`guideCacheKey` 里的「该节正文 hash」**（见 extract-knowledge.ts）。
 * 所以：同一份材料重跑（或只改了某一节的正文/prompt），没改动的节自动复用，
 * 改动的节才重新抽取。整份 md 的身份只用于人眼核对「这是哪份材料」，不再决定失效。
 */
export function sourceCheckpointKey(sourcePath: string): string {
  return sha(sourcePath)
}

/**
 * 抽取检查点。**每次 put 都立刻落盘**（不是退出时才写）——退出时才写等于没解决断电/被 kill。
 *
 * 写入走「临时文件 + rename」：中途崩溃只会留下一个 `.tmp`，正式文件永远是完整的 JSON。
 * 直接覆写正式文件的话，崩在 write 中间会留下半截 JSON，下一次读出来是解析错误，
 * 于是「有检查点」反而变成「每次都要人工删文件」。
 */
export class ExtractCheckpoint {
  readonly file: string
  private data: CheckpointFile
  hits = 0
  misses = 0

  constructor(dir: string, sourceKey: string) {
    // 文件名按源身份算（见 `sourceCheckpointKey`）：稳定的源路径 → 稳定的文件名，
    // 正文怎么改都不换文件。每节是否复用由 `sectionCacheKey` 独立决定。
    this.file = join(dir, `${(sourceKey || 'unknown').slice(0, 16)}.json`)
    this.data = this.load(sourceKey)
  }

  private load(sourceKey: string): CheckpointFile {
    const empty: CheckpointFile = {
      version: FILE_VERSION,
      doc: sourceKey,
      saved_at: '',
      sections: {},
      guides: {},
    }
    if (!existsSync(this.file)) return empty
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as CheckpointFile
      // 只按**结构版本**作废：版本不符才整份当没有。
      // 不再按「整份正文」作废——文件已经按源身份命名，正文改了不该让整份检查点失效，
      // 每节是否复用由 sectionCacheKey 里的「该节正文 hash」独立决定（见 extract-knowledge.ts）。
      // 不同材料因为源路径不同 → 文件名不同 → 天然隔离，无需再用 raw.doc 二次拒绝。
      if (raw.version !== FILE_VERSION) return empty
      // 用当前源身份覆盖 doc 字段（便于人眼核对这是哪份材料），不影响复用判断。
      return { ...empty, ...raw, doc: sourceKey, sections: raw.sections ?? {}, guides: raw.guides ?? {} }
    } catch {
      // 坏文件挪开留证：直接删掉会让人以为「检查点机制没生效」，留着还能看是哪儿写坏的
      try {
        renameSync(this.file, `${this.file}.bad`)
      } catch {
        /* 挪不动就算了，别让读检查点把整章拖死 */
      }
      return empty
    }
  }

  getSection(key: string): SectionSnapshot | undefined {
    const hit = this.data.sections[key]
    if (hit) this.hits++
    else this.misses++
    return hit
  }

  putSection(key: string, snap: SectionSnapshot): void {
    this.data.sections[key] = snap
    this.flush()
  }

  getGuide(key: string): string | undefined {
    const hit = this.data.guides[key]
    if (hit) this.hits++
    else this.misses++
    return hit
  }

  putGuide(key: string, guide: string): void {
    this.data.guides[key] = guide
    this.flush()
  }

  /** 已复用 / 需新抽 的节数（导读也计数，用于一句人话总结）。 */
  summary(): string {
    const total = this.hits + this.misses
    if (total === 0) return '检查点：本次没有可复用的条目'
    return `检查点：复用 ${this.hits}/${total} 次抽取，省下 ${this.hits} 次模型调用`
  }

  private flush(): void {
    this.data.saved_at = new Date().toISOString()
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data), 'utf8')
    renameSync(tmp, this.file)
  }
}
