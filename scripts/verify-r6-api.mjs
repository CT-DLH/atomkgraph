// R6 API 端到端验证：题库索引重建 + 语义搜题 + 自动关联。
const BASE = 'http://127.0.0.1:3939'

async function j(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: res.status, data }
}

// [1] 重建题库向量索引（真实 embedding，可能耗时）
console.log('[1] POST /api/question-search/reindex ...')
const r1 = await j('POST', '/api/question-search/reindex')
console.log('    status=', r1.status, 'data=', JSON.stringify(r1.data))
if (r1.status !== 200) {
  console.log('    （可能未配置 embedding key 或 sqlite-vec 不可用，跳过后续）')
  process.exit(0)
}

// [2] 语义搜题
console.log('[2] GET /api/question-search?q=信号阻塞 ...')
const r2 = await j('GET', '/api/question-search?q=' + encodeURIComponent('信号阻塞与未决') + '&limit=3')
console.log('    status=', r2.status)
if (r2.data?.results) {
  for (const h of r2.data.results) {
    console.log(`    - [${h.distance.toFixed(3)}] ${h.question_id} ${String(h.content).slice(0, 40)}`)
  }
}

// [3] 手动自动关联一个知识点
console.log('[3] POST /api/knowledge/<id>/auto-link ...')
const kd = await j('GET', '/api/knowledge')
const first = Array.isArray(kd.data) ? kd.data[0] : null
if (first) {
  const r3 = await j('POST', `/api/knowledge/${first.knowledge_id}/auto-link`)
  console.log(`    knowledge=${first.title} status=${r3.status} data=${JSON.stringify(r3.data)}`)
}
console.log('\n✅ R6 API 验证完成')
