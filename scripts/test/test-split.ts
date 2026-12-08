// Phase 0 - P0：AI 拆解质量验证
// 用法：npm run verify:split -- <输入.md>
// 无 API key 时以 mock 模式跑通流程

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, basename } from 'node:path'
import { chat, loadConfig } from '../lib/llm.js'
import { SPLIT_SYSTEM_PROMPT, buildSplitUserPrompt } from '../lib/split-prompt.js'
import { contentHash } from '../../packages/core/src/mastery.js'

interface SplitNode {
  title: string
  content: string
  parent_hint: string | null
  knowledge_type: string
  children?: SplitNode[]
}

function flatten(nodes: SplitNode[], parent: string | null = null, out: SplitNode[] = []): SplitNode[] {
  for (const n of nodes) {
    out.push({ ...n, parent_hint: parent })
    if (n.children?.length) flatten(n.children, n.title, out)
  }
  return out
}

async function main() {
  const inputPath = process.argv[2]
  const outDir = resolve(process.cwd(), 'scripts/output')
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  let text: string
  let name: string
  if (inputPath && existsSync(inputPath)) {
    text = readFileSync(inputPath, 'utf-8')
    name = basename(inputPath, '.md')
  } else {
    text = '进程有三种基本状态：运行态、就绪态、阻塞态。运行态指进程正在 CPU 上执行。就绪态指进程已具备运行条件，等待 CPU。阻塞态指进程等待某事件（如 I/O 完成）。状态转换：时间片耗尽使运行态→就绪态；被调度使就绪态→运行态；等待 I/O 使运行态→阻塞态；I/O 完成使阻塞态→就绪态。'
    name = 'builtin-sample'
    console.log('[info] 未提供输入文件，使用内置样例文本')
  }

  const cfg = loadConfig('SPLIT')
  console.log(`[config] provider=${cfg.provider} model=${cfg.model} hasKey=${!!cfg.apiKey}`)
  if (cfg.provider === 'mock' || !cfg.apiKey) {
    console.log('[warn] 未配置 API key，将以 MOCK 模式运行（仅验证流程，不代表真实拆解质量）')
  }

  const t0 = Date.now()
  const raw = await chat(cfg, [
    { role: 'system', content: SPLIT_SYSTEM_PROMPT },
    { role: 'user', content: buildSplitUserPrompt(text) },
  ], { json: true })
  const elapsed = Date.now() - t0

  let parsed: { children: SplitNode[] }
  try {
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()
    parsed = JSON.parse(cleaned)
  } catch (e) {
    console.error('[error] 无法解析 LLM 返回的 JSON：', (e as Error).message)
    console.error('原始返回：', raw.slice(0, 500))
    process.exit(1)
  }

  const flat = flatten(parsed.children ?? [])

  // 粒度质量自检
  const leafCount = flat.filter((n) => !n.children?.length).length
  const report = {
    input: name,
    provider: cfg.provider,
    model: cfg.model,
    elapsed_ms: elapsed,
    total_nodes: flat.length,
    leaf_nodes: leafCount,
    nodes: flat.map((n) => ({
      title: n.title,
      parent_hint: n.parent_hint,
      knowledge_type: n.knowledge_type,
      content_length: n.content?.length ?? 0,
      content_hash: contentHash(n.content ?? ''),
      // 粒度自检
      too_short: (n.content?.length ?? 0) < 50,
      too_long: (n.content?.length ?? 0) > 500,
    })),
  }

  const reportPath = resolve(outDir, `split-${name}.json`)
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf-8')

  console.log('\n===== 拆解结果 =====')
  for (const n of report.nodes) {
    const flag = n.too_short ? ' ⚠太短' : n.too_long ? ' ⚠太长' : ''
    console.log(`- [${n.knowledge_type}] ${n.title} (${n.content_length}字)${flag}`)
  }
  console.log(`\n总计：${report.total_nodes} 个节点（叶子 ${report.leaf_nodes}）`)
  console.log(`耗时：${elapsed}ms`)
  console.log(`报告已写入：${reportPath}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
