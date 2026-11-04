// R27 变异测试辅助脚本：备份 → 注入 → 跑测试 → 还原。
// 运行：node scripts/mutate-r27.mjs M1
//
// 存在的理由：R26 踩过两个环境坑，写死在这里免得再踩——
//   ① 仓库文件是 **CRLF**，`sed`/`cat -A` 在 Git Bash 下看着像 LF，
//      只有 node 的 JSON.stringify 才暴露 `^M$` → 正则必须容忍 `\r?\n`；
//   ② **Git Bash 的 /tmp 与 node 眼里的 /tmp 不是同一路径**（node 会解析成
//      盘符相对的 `d:\tmp`），跨 shell 传路径必须写 Windows 绝对路径。
//
// 判「通过」的标准不是「脚本报错」，而是**断言干净变红**：
// 崩溃式红（脚本中途抛异常带走后面几十条断言）等于失去定位能力，不算通过。

import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const ROOT = 'D:/work/project/knowledge_map/atomkgraph'
const BAK = 'C:/Users/30520/AppData/Local/Temp/akg-bak-r27'
const T = (p) => join(ROOT, p)
const TSX = join(ROOT, 'node_modules/tsx/dist/cli.mjs')

mkdirSync(BAK, { recursive: true })

const TARGETS = {
  'relation-repo.ts': 'packages/core/src/repositories/relation-repo.ts',
  'knowledge-service.ts': 'packages/core/src/services/knowledge-service.ts',
  'references.ts': 'packages/shared/src/references.ts',
}

// 首次运行时建立基线备份
for (const [name, rel] of Object.entries(TARGETS)) {
  const bakPath = join(BAK, name)
  try {
    readFileSync(bakPath)
  } catch {
    copyFileSync(T(rel), bakPath)
    console.log(`备份 ${name}`)
  }
}

const TESTS = ['scripts/test-r27-relations-refs.ts', 'apps/mcp/verify-r27-api.mjs']

function runTests() {
  const out = []
  for (const t of TESTS) {
    try {
      const stdout = execFileSync(process.execPath, [TSX, t], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const m = stdout.match(/总计 (\d+) 项：✅ (\d+) \/ ❌ (\d+)/)
      out.push({ test: t, crashed: false, failed: m ? Number(m[3]) : -1, line: m ? m[0] : '(无总计行)' })
    } catch (e) {
      const stdout = String(e.stdout ?? '')
      const stderr = String(e.stderr ?? '')
      const m = stdout.match(/总计 (\d+) 项：✅ (\d+) \/ ❌ (\d+)/)
      out.push({
        test: t,
        crashed: !m,
        failed: m ? Number(m[3]) : -1,
        // 崩溃时把 stderr 一起带上——否则「崩了」这个结论没有任何定位价值
        line: m ? m[0] : `stdout尾: ${stdout.trim().split('\n').slice(-1)[0] ?? '(空)'} | stderr: ${stderr.trim().split('\n').slice(0, 3).join(' / ')}`,
      })
    }
  }
  return out
}

const MUTATIONS = {
  // --- 关系编辑的三道前置校验 ---
  M1: {
    file: 'relation-repo.ts',
    desc: 'update() 去掉端点存在性校验（允许指向不存在的节点）',
    find: /if \(changed\.includes\(field\) && !opts\.knowledgeExists\(next\[field\]\)\) \{/,
    repl: 'if (false) {',
  },
  M2: {
    file: 'relation-repo.ts',
    desc: 'update() 去掉自环校验',
    find: /if \(next\.source_id === next\.target_id\) \{\r?\n/,
    repl: 'if (false) {\n',
  },
  M3: {
    file: 'relation-repo.ts',
    desc: 'update() 去掉等价关系查重（交给 SQL 抛 UNIQUE）',
    find: /if \(changed\.some\(\(f\) => f === 'source_id' \|\| f === 'target_id' \|\| f === 'relation_type'\)\) \{/,
    repl: 'if (false) {',
  },
  M4: {
    file: 'relation-repo.ts',
    desc: 'update() 空 patch 也照写（changed=[] 不拒绝）',
    find: /if \(changed\.length === 0\) \{\r?\n/,
    repl: 'if (false) {\n',
  },
  // --- 关系删除 ---
  M5: {
    file: 'knowledge-service.ts',
    desc: 'deleteRelation() 不返回被删关系快照',
    find: /return \{ ok: true, relation: current \}\r?\n  \}\r?\n/,
    repl: 'return { ok: true }\n  }\n',
  },
  M6: {
    file: 'knowledge-service.ts',
    desc: 'deleteRelation() 对不存在的 id 也返回 ok',
    find: /if \(!current\) return \{ ok: false, error: `关系不存在: \$\{id\}` \}\r?\n/,
    repl: 'if (!current) return { ok: true }\n',
  },
  // --- 文献检索 ---
  M7: {
    file: 'references.ts',
    desc: 'matchReferences 大小写敏感（去掉 toLowerCase）',
    find: /key \+= ch\.toLowerCase\(\)/,
    repl: 'key += ch',
  },
  M8: {
    file: 'references.ts',
    desc: 'matchReferences 不再剔除标点（原样比较）',
    find: /if \(STRIP_CHAR_RE\.test\(ch\)\) continue\r?\n/,
    repl: '',
  },
  M9: {
    file: 'references.ts',
    desc: 'matchReferences 默认 mode 改成 any（放宽为命中任一）',
    find: /const mode = opts\.mode \?\? 'all'/,
    repl: "const mode = opts.mode ?? 'any'",
  },
  M10: {
    file: 'references.ts',
    desc: 'matchReferences 改用「任一命中」的判定（忽略 mode）',
    find: /mode === 'any' \? tokens\.some\(\(t\) => key\.includes\(t\)\) : tokens\.every\(\(t\) => key\.includes\(t\)\)/,
    repl: "tokens.some((t) => key.includes(t))",
  },
}

const which = process.argv[2]
if (!which || !MUTATIONS[which]) {
  console.log('用法: node scripts/mutate-r27.mjs <' + Object.keys(MUTATIONS).join('|') + '>')
  process.exit(1)
}
const m = MUTATIONS[which]
const rel = TARGETS[m.file]
const src = T(rel)
const original = readFileSync(join(BAK, m.file), 'utf8')
const mutated = original.replace(m.find, m.repl)
if (mutated === original) {
  console.log(`❌ 变异 ${which} 的模式没匹配上，脚本本身有问题（先修脚本再谈结论）`)
  process.exit(1)
}
writeFileSync(src, mutated, 'utf8')
console.log(`注入 ${which}: ${m.desc}`)
try {
  const results = runTests()
  let ok = true
  for (const r of results) {
    if (r.crashed) {
      console.log(`  ❌ ${r.test} 崩溃（不是干净变红）: ${r.line}`)
      ok = false
    } else if (r.failed <= 0) {
      console.log(`  ❌ ${r.test} 仍然全绿 —— 测试没抓住这个 bug`)
      ok = false
    } else {
      console.log(`  ✅ ${r.test} 干净变红 ${r.line}`)
    }
  }
  console.log(ok ? `\n${which} 通过` : `\n${which} 未通过`)
} finally {
  writeFileSync(src, original, 'utf8')
  console.log(`已还原 ${m.file}`)
}
