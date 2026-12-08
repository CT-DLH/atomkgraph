// 召回层（多路融合）+ 判定层（解析/校验）+ 设置服务 测试（R7）。
// 运行：npx tsx scripts/test-recall.ts

import {
  openDatabase,
  KnowledgeService,
  SettingsService,
  RecallService,
  normalizeForMatch,
  bigrams,
  parseJudgeDecision,
  validateDecision,
} from '../../packages/core/src/index.js'

let n = 0
function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败: ${msg}`)
  n++
}

const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const settings = new SettingsService(db)
const recall = new RecallService(db, settings, null)

// ---------------------------------------------------------------- [1] 文本工具
assert(normalizeForMatch('泰勒 展开。') === '泰勒展开', '[1] 去空白与标点')
assert(normalizeForMatch('ＡＢＣ') === 'abc', '[1] 全角转半角 + 小写')
assert(bigrams('进程管理').length === 3, '[1] bigram 数 = 字符数 - 1')
assert(bigrams('进程').length === 1, '[1] 两字词整词成一个 bigram')
assert(bigrams('').length === 0, '[1] 空串无 bigram')
console.log('[1] 文本工具 OK')

// ---------------------------------------------------------------- [2] 建数据
const now = new Date().toISOString()
const insTag = db.prepare(
  'INSERT INTO tag(tag_id,name,parent_tag_id,description,sort_order,create_time,update_time) VALUES(?,?,?,?,0,?,?)',
)
insTag.run('tag_math', '数学', null, '', now, now)
insTag.run('tag_calc', '微积分', 'tag_math', '', now, now)
insTag.run('tag_cs', '计算机', null, '', now, now)

const PROC_CONTENT =
  '进程是程序在数据集合上的一次运行过程，进程管理包括创建、调度、状态转换与销毁。'
const osRoot = ks.create({ title: '操作系统' })
const proc = ks.create({
  title: '进程管理',
  parent_id: osRoot.knowledge_id,
  tag_ids: ['tag_cs'],
  content: PROC_CONTENT,
})
const mem = ks.create({
  title: '内存管理',
  parent_id: osRoot.knowledge_id,
  tag_ids: ['tag_cs'],
  content: '内存管理负责物理内存分配与回收，含虚拟内存、分页、页面置换算法。',
})
const series = ks.create({
  title: '级数',
  tag_ids: ['tag_calc'],
  content: '级数是数列各项的求和，包含正项级数、幂级数、傅里叶级数。',
})
console.log('[2] 建数据 OK ->', [osRoot, proc, mem, series].map((k) => k.title).join(' / '))

// ---------------------------------------------------------------- [3] 标题通道
const rTitle = await recall.recall({ title: '进程管理' })
assert(rTitle.candidates.length > 0, '[3] 应有候选')
assert(rTitle.candidates[0]!.knowledge_id === proc.knowledge_id, '[3] 完全同名标题排第一')
assert(rTitle.candidates[0]!.sources.includes('title'), '[3] 命中来源含 title')
assert(rTitle.candidates[0]!.path.includes('操作系统'), '[3] 候选带树路径面包屑')
console.log(
  '[3] 标题通道 OK ->',
  rTitle.candidates.map((c) => `${c.title}(${c.sources.join('+')})`).join(' / '),
)

// ---------------------------------------------------------------- [4] 指纹通道
const rHash = await recall.recall({ title: '进程管理', content: PROC_CONTENT })
assert(rHash.candidates[0]!.knowledge_id === proc.knowledge_id, '[4] 指纹命中同一节点')
assert(rHash.candidates[0]!.sources.includes('hash'), '[4] 命中来源含 hash')
// 指纹一致是等价判断（不是相似度阈值），故带置顶加成
assert(rHash.candidates[0]!.score > 1, '[4] hash 命中带置顶加成')
console.log('[4] 指纹通道 OK -> score =', rHash.candidates[0]!.score)

// ---------------------------------------------------------------- [5] 词法通道
const rLex = await recall.recall({ title: '进程管理' }, 5)
const procHit = rLex.candidates.find((c) => c.knowledge_id === proc.knowledge_id)
assert(procHit !== undefined, '[5] 词法召回命中「进程管理」')
assert(procHit!.sources.includes('lexical'), '[5] 命中来源含 lexical')
// 无关主题不该被拉进来抢占高排名
assert(rLex.candidates[0]!.knowledge_id !== series.knowledge_id, '[5] 无关主题不在首位')
console.log('[5] 词法通道 OK')

// ---------------------------------------------------------------- [6] 标签通道
const rTag = await recall.recall({ title: '一个和标签无关的标题', tag_ids: ['tag_calc'] })
const seriesHit = rTag.candidates.find((c) => c.knowledge_id === series.knowledge_id)
assert(seriesHit !== undefined, '[6] 同标签节点被召回')
assert(seriesHit!.sources.includes('tag'), '[6] 命中来源含 tag')
console.log('[6] 标签通道 OK ->', rTag.candidates.map((c) => c.title).join(' / '))

// ---------------------------------------------------------------- [7] 通道开关可降级
settings.save({ recall: { channels: { tag: false } } })
const rOff = await recall.recall({ title: '一个和标签无关的标题', tag_ids: ['tag_calc'] })
const tagDiag = rOff.diagnostics.find((d) => d.channel === 'tag')!
assert(tagDiag.ok === false && tagDiag.error === '已关闭', '[7] 关闭的通道在诊断里标记为未启用')
assert(!rOff.candidates.some((c) => c.sources.includes('tag')), '[7] 关闭后不再产生 tag 来源')
settings.save({ recall: { channels: { tag: true } } })
console.log('[7] 通道开关 OK')

// ---------------------------------------------------------------- [8] 设置服务
const pub = settings.publicView()
assert(pub.embedding.backend === 'online', '[8] 默认后端为 online')
assert(!('apiKey' in pub.embedding), '[8] 对外视图不含 apiKey 字段')
assert(typeof pub.embedding.hasApiKey === 'boolean', '[8] 以 hasApiKey 布尔值代替明文')
settings.save({ embedding: { backend: 'local-builtin', apiKey: 'sk-secret-value' } })
const pub2 = settings.publicView()
assert(pub2.embedding.backend === 'local-builtin', '[8] 保存的后端生效')
assert(!JSON.stringify(pub2).includes('sk-secret-value'), '[8] 密钥不出现在对外视图')
assert(settings.get().embedding.apiKey === 'sk-secret-value', '[8] 内部仍可读回密钥供调用用')
// 局部更新不应抹掉未传的字段
settings.save({ embedding: { builtinModel: 'Xenova/bge-base-zh-v1.5' } })
assert(settings.get().embedding.backend === 'local-builtin', '[8] 局部更新保留其他字段')
assert(settings.get().embedding.apiKey === 'sk-secret-value', '[8] 局部更新不清空密钥')
settings.save({ embedding: { backend: 'off', apiKey: '' } })
console.log('[8] 设置持久化与脱敏 OK')

// ---------------------------------------------------------------- [9] 判定解析容错
const good = parseJudgeDecision(
  '{"action":"merge","target_id":"kn_1","rationale":"同一概念","confidence":0.9}',
)
assert(good?.action === 'merge' && good.target_id === 'kn_1', '[9] 解析标准 JSON')
const fenced = parseJudgeDecision('```json\n{"action":"new","target_id":null,"confidence":"0.8"}\n```')
assert(fenced?.action === 'new', '[9] 能剥离 markdown 围栏')
assert(fenced?.confidence === 0.8, '[9] 字符串数字转为数值')
const noisy = parseJudgeDecision('好的，我的判断是 {"action":"new","confidence":100}')
assert(noisy?.confidence === 1, '[9] 置信度上限裁剪到 1')
assert(parseJudgeDecision('模型认为应该新建') === null, '[9] 无 JSON 返回 null（触发降级）')
assert(parseJudgeDecision('{"action":"explode"}') === null, '[9] 非法 action 返回 null')
assert(parseJudgeDecision('') === null, '[9] 空输入返回 null')
console.log('[9] 判定解析容错 OK')

// ---------------------------------------------------------------- [10] 判定自洽性
const valid = new Set(['kn_1', 'kn_2'])
assert(
  validateDecision(
    { action: 'new', target_id: null, parent_id: null, rationale: '', confidence: 0.5 },
    valid,
  ) !== null,
  '[10] new 不需要目标节点',
)
assert(
  validateDecision(
    { action: 'merge', target_id: 'kn_9', parent_id: null, rationale: '', confidence: 0.5 },
    valid,
  ) === null,
  '[10] 编造的 target_id 被拒绝',
)
const cleaned = validateDecision(
  { action: 'merge', target_id: 'kn_1', parent_id: 'kn_7', rationale: '', confidence: 0.5 },
  valid,
)
assert(cleaned !== null && cleaned.parent_id === null, '[10] 编造 parent_id 被清空但保留决策')
console.log('[10] 判定自洽性 OK')

console.log(`\n✅ 召回 / 判定 / 设置测试全部通过（${n} 项断言）`)
db.close()
