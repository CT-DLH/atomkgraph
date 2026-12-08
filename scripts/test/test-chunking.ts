// 分块 + 复习历史测试（Phase 4 增强）
// 运行：npx tsx scripts/test-chunking.ts

import {
  chunkContent,
  parseBlocks,
  openDatabase,
  KnowledgeService,
  ReviewService,
  ReviewHistoryRepository,
} from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
}

// ---- 1) 分块纯函数 ----
const blocks = parseBlocks('# 标题\n\n段落一。\n\n```js\nconst x=1\n```\n\n段落二。')
assert(blocks.some((b) => b.type === 'header'), '应识别标题块')
assert(blocks.some((b) => b.type === 'code'), '应识别代码块')
assert(blocks.filter((b) => b.type === 'text').length >= 1, '应识别文本块')
console.log('[1] parseBlocks OK ->', blocks.map((b) => b.type).join(','))

// 空内容
assert(chunkContent('').length === 0, '空内容应返回空数组')
// 短内容 → 单块
assert(chunkContent('短内容').length === 1, '短内容应单块')
// 代码块完整
const codeChunks = chunkContent('# T\n\n```js\nconst a=1\nconst b=2\n```')
assert(codeChunks.some((c) => c.includes('const a=1') && c.includes('const b=2')), '代码块应完整')
console.log('[2] chunkContent 基础 OK')

// 长文本 → 多块 + 重叠
const long = '这是第一句话。这是第二句话。这是第三句话。'.repeat(80)
const longChunks = chunkContent(long, { target: 200, max: 300, overlap: 20 })
assert(longChunks.length > 1, `长文本应切多块，实际 ${longChunks.length}`)
console.log(`[3] 长文本分块 OK -> ${longChunks.length} 块`)

// ---- 2) review_history ----
const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const review = new ReviewService(db)
const histRepo = new ReviewHistoryRepository(db)

const k = ks.create({ title: '测试知识点', content: '内容' })
const f1 = review.recordAnswer(k.knowledge_id, 5)!
const f2 = review.recordAnswer(k.knowledge_id, 1)!
assert(f1 !== null && f2 !== null, '答题应返回反馈')

const hist = histRepo.findByKnowledge(k.knowledge_id)
assert(hist.length === 2, `应有 2 条复习历史，实际 ${hist.length}`)
// 倒序：最新在前（grade 1 那条）
assert(hist[0]!.quality === 1, '最新一条 quality 应为 1')
assert(hist[1]!.quality === 5, '较早一条 quality 应为 5')
// 掌握度前后
assert(hist[1]!.mastery_before === 0, '首次复习前掌握度应为 0')
assert(hist[1]!.mastery_after! > 0, '首次复习后掌握度应 > 0')
console.log(`[4] review_history OK -> ${hist.length} 条，前后掌握度 ${hist[1]!.mastery_before}→${hist[1]!.mastery_after}`)

db.close()
console.log('\n✅ 分块 + 复习历史测试全部通过')
