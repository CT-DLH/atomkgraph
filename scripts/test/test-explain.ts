// 真实 LLM 讲解生成测试（nvidia/nemotron-3.5-lightning-30b-a3b）
// 走 ExplainService，验证从 prompt 到 Markdown 讲解的完整链路。
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { ExplainService } from '../../packages/core/src/services/explain-service.js'

process.loadEnvFile('.env')

const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const k = ks.create({ title: '极限的定义', content: '' })
console.log('知识点:', k.title, k.knowledge_id)

const explain = new ExplainService(db)
console.log('调用模型生成讲解中…')
const t0 = Date.now()
const r = await explain.generateAndSave(k.knowledge_id)
console.log('耗时', ((Date.now() - t0) / 1000).toFixed(1), 's')
console.log('--- 讲解正文 ---')
console.log(r?.content)
console.log('--- 落库校验 ---')
console.log('saved:', r?.saved, '| 库中 content 长度:', ks.get(k.knowledge_id)?.content.length)
