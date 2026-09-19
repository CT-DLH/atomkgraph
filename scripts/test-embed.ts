// Phase 0 - P1：Embedding API 成本 / 延迟 / 限流验证
// 用法：npm run verify:embed
// 无 API key 时以 mock 模式跑通流程

import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

interface EmbedConfig {
  provider: string
  model: string
  apiKey: string
  baseUrl: string
}

function loadEmbedConfig(): EmbedConfig {
  const provider = process.env.EMBEDDING_PROVIDER ?? 'mock'
  const model = process.env.EMBEDDING_MODEL ?? 'mock-model'
  const keyMap: Record<string, string> = {
    dashscope: 'DASHSCOPE_API_KEY',
    openai: 'OPENAI_API_KEY',
  }
  const baseMap: Record<string, string> = {
    dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    openai: 'https://api.openai.com/v1',
  }
  return {
    provider,
    model,
    apiKey: process.env[keyMap[provider] ?? ''] ?? '',
    baseUrl: baseMap[provider] ?? '',
  }
}

/** 生成模拟的原子知识点文本（中文，长度接近真实） */
function genSampleTexts(n: number): string[] {
  const texts: string[] = []
  for (let i = 0; i < n; i++) {
    texts.push(
      `知识点 ${i}：进程状态转换。运行态指进程正在 CPU 上执行指令，就绪态指进程已具备运行条件但等待 CPU 分配，阻塞态指进程等待某外部事件完成。`,
    )
  }
  return texts
}

async function embedBatch(cfg: EmbedConfig, texts: string[]): Promise<number[][]> {
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    // mock：返回可预测的伪向量
    return texts.map((t) => {
      const v = new Array(8).fill(0).map((_, i) => (t.length % (i + 7)) / 10)
      return v
    })
  }
  const res = await fetch(`${cfg.baseUrl}/embeddings`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({ model: cfg.model, input: texts }),
  })
  if (!res.ok) throw new Error(`Embedding ${res.status}: ${await res.text()}`)
  const data = (await res.json()) as { data: Array<{ embedding: number[] }> }
  return data.data.map((d) => d.embedding)
}

async function main() {
  const outDir = resolve(process.cwd(), 'scripts/output')
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  const cfg = loadEmbedConfig()
  console.log(`[config] provider=${cfg.provider} model=${cfg.model} hasKey=${!!cfg.apiKey}`)
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    console.log('[warn] 未配置 API key，将以 MOCK 模式运行')
  }

  // 分三档测试：单条、批量 10、批量 100（模拟一本书的原子点数）
  const scenarios = [1, 10, 100]
  const results: Array<{
    batch_size: number
    elapsed_ms: number
    per_item_ms: number
    dim: number
    ok: boolean
  }> = []

  for (const size of scenarios) {
    const texts = genSampleTexts(size)
    const t0 = Date.now()
    try {
      const vecs = await embedBatch(cfg, texts)
      const elapsed = Date.now() - t0
      results.push({
        batch_size: size,
        elapsed_ms: elapsed,
        per_item_ms: Number((elapsed / size).toFixed(2)),
        dim: vecs[0]?.length ?? 0,
        ok: true,
      })
      console.log(`  批量 ${size}: ${elapsed}ms（${(elapsed / size).toFixed(2)}ms/条, ${vecs[0]?.length ?? 0}维）`)
    } catch (e) {
      results.push({ batch_size: size, elapsed_ms: -1, per_item_ms: -1, dim: 0, ok: false })
      console.error(`  批量 ${size}: 失败 - ${(e as Error).message}`)
    }
  }

  // 估算一本书（3000 原子点）的成本与耗时
  const perItem = results.find((r) => r.ok && r.batch_size === 100)?.per_item_ms ?? 0
  const estimate = {
    book_atoms: 3000,
    estimated_ms: Math.round(perItem * 3000),
    estimated_minutes: Number(((perItem * 3000) / 60000).toFixed(1)),
    note: '基于 100 条批量的单条耗时线性外推，实际受限流影响可能更慢',
  }

  const report = { provider: cfg.provider, model: cfg.model, results, estimate }
  const reportPath = resolve(outDir, 'embed-report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf-8')
  console.log(`\n估算：一本书 3000 个原子点约需 ${estimate.estimated_minutes} 分钟（${estimate.estimated_ms}ms）`)
  console.log(`报告已写入：${reportPath}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
