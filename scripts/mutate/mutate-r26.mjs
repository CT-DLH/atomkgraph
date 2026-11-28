// R26 变异测试辅助：备份 -> 注入 -> 跑测试 -> 还原
// 用法: node scripts/mutate-r26.mjs <M10|M11>
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

// 注意：Git Bash 的 /tmp 与 node 眼里的 /tmp 不是同一路径（node 会把 /tmp 解析成 d:\tmp）
const BAK = 'C:/Users/30520/AppData/Local/Temp/akg-bak-r26'
const ROOT = 'D:/work/project/knowledge_map/atomkgraph'
const T = (p) => join(ROOT, p)

const MUTATIONS = {
  // detail() 的 children 置空（多行整表达式替换，避免只换首行留残片）
  M10: {
    file: 'packages/core/src/services/knowledge-service.ts',
    test: ['node', 'node_modules/tsx/dist/cli.mjs', 'scripts/test-r26-feedback.ts'],
    apply: (s) =>
      s.replace(
        /      children: this\.repo\.findChildren\(id\)\.map\(\(c\) => \(\{\r?\n        knowledge_id: c\.knowledge_id,\r?\n        title: c\.title,\r?\n      \}\)\),/,
        '      children: [] as Array<{ knowledge_id: string; title: string }>, // MUTATION10',
      ),
    expect: '[8a] / F 组',
  },
  // resolveContentFile 直接 return（content_file 四道护栏全部失效）
  M11: {
    file: 'apps/mcp/src/server.ts',
    test: ['node', 'node_modules/tsx/dist/cli.mjs', 'apps/mcp/verify-r26-api.mjs'],
    apply: (s) =>
      s.replace(
        /function resolveContentFile\(a: Record<string, unknown>\): void \{\r?\n  const raw = a\.content_file\r?\n  if \(raw === undefined\) return/,
        'function resolveContentFile(a: Record<string, unknown>): void {\r\n  return // MUTATION11\r\n  const raw = a.content_file\r\n  if (raw === undefined) return',
      ),
    expect: '[10a]-[10g]',
  },
}

const id = process.argv[2]
const m = MUTATIONS[id]
if (!m) {
  console.error(`未知变异: ${id}，可用: ${Object.keys(MUTATIONS).join(', ')}`)
  process.exit(1)
}

const file = T(m.file)
const bak = join(BAK, m.file.split('/').pop())
const before = readFileSync(file, 'utf8')
const injected = m.apply(before)
if (injected === before) {
  console.error(`${id} 注入失败：模式未匹配（文件可能已变）`)
  process.exit(1)
}
writeFileSync(file, injected, 'utf8')
console.log(`${id} 注入成功 -> ${m.file}（期望 ${m.expect} 变红）`)
console.log(`还原命令: cp "${bak}" "${m.file}"`)
