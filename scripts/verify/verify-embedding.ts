// 手工验证脚本（需要真实 embedding 后端，故不进快速测试套件）：
//   embedding 后端 → SearchService 向量索引 → 检索 的完整链路。
//
// 用法：
//   npx tsx scripts/verify-embedding.ts                      # 默认 local-builtin（内置推理）
//   npx tsx scripts/verify-embedding.ts local-http           # Ollama / LM Studio
//   npx tsx scripts/verify-embedding.ts online               # 在线 API（读 .env 的 key）
//
// 首次跑 local-builtin 会下载 ~24MB 量化 ONNX 权重到 .cache/（已 gitignore），
// 之后走缓存，冷启动约 0.5s、热启动更快。
import {
  openDatabase,
  KnowledgeService,
  SettingsService,
  SearchService,
  createEmbedder,
  type EmbedBackend,
} from '../../packages/core/src/index.js'

const backend = (process.argv[2] ?? 'local-builtin') as EmbedBackend

const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const settings = new SettingsService(db)
settings.save({ embedding: { backend } })

const cfg = settings.get().embedding
const key = settings.resolveApiKey(cfg)
if (cfg.backend === 'online' && !key) {
  console.log(`✗ 后端 online 需要 API key（库里没配，环境变量也没读到）`)
  process.exit(1)
}
const embedder = createEmbedder(cfg, key)
console.log('[0] 后端 =', embedder.label, '| backend =', embedder.backend)

const t0 = Date.now()
const probe = await embedder.probe()
console.log(
  `[1] 探测：ok=${probe.ok} dim=${probe.dim} 耗时=${probe.ms}ms（含首次加载 ${Date.now() - t0}ms）`,
)
if (!probe.ok) {
  console.log('    失败原因:', probe.error)
  process.exit(1)
}

const search = new SearchService(
  db,
  (t, r) => embedder.embed(t, r),
  (ts, r) => embedder.embedBatch(ts, r),
)
console.log('[2] sqlite-vec 可用 =', search.available)

ks.create({
  title: '进程管理',
  content: '进程是程序在数据集合上的一次运行过程，进程管理包括创建、调度、状态转换与销毁。',
})
ks.create({
  title: '内存管理',
  content: '内存管理负责物理内存的分配与回收，包含虚拟内存、分页、页面置换算法。',
})
ks.create({ title: '泰勒展开', content: '泰勒展开用多项式逼近函数，利用各阶导数构造多项式。' })

const chunks = await search.reindexAll()
console.log('[3] 索引块数 =', chunks)

// 期望 top-1 命中：进程管理 / 内存管理 / 泰勒展开。
// 误配项的距离应明显大于命中项（实测命中 ~0.76、误配 >1.05）。
let allOk = true
const cases: Array<[string, string]> = [
  ['进程的调度与状态切换', '进程管理'],
  ['内存怎么分配', '内存管理'],
  ['泰勒公式推导', '泰勒展开'],
]
for (const [q, expect] of cases) {
  const hits = await search.search(q, 2)
  const top = hits[0]
  const ok = top?.title === expect
  if (!ok) allOk = false
  console.log(
    `[4] ${ok ? '✓' : '✗'} 「${q}」→ ${hits.map((h) => `${h.title}(${h.distance.toFixed(4)})`).join(' / ') || '（无结果）'}`,
  )
}

db.close()
if (!allOk) {
  console.log('\n✗ 有查询未命中期望节点')
  process.exit(1)
}
console.log('\n✅ embedding 链路端到端可用')
