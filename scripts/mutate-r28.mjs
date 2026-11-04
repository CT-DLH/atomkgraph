// R28 变异测试：备份 → 注入 → 跑测试 → 还原。
// 运行：node scripts/mutate-r28.mjs M1
//
// 判「通过」的标准是**断言干净变红**：脚本不能崩（崩溃式红会带走后面几十条断言，
// 失去定位能力），且必须是「该红的那几个脚本」红——别的脚本跟着红说明断言耦合错了。
//
// 环境坑（R26 踩过，照抄结论）：
//   ① 仓库文件是 CRLF，Git Bash 的 sed 看不出来 → 正则一律写 `\r?\n`；
//   ② Git Bash 的 /tmp 与 node 眼里的 /tmp 不是同一路径 → 备份目录写 Windows 绝对路径。

import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const ROOT = 'D:/work/project/knowledge_map/atomkgraph'
const BAK = 'C:/Users/30520/AppData/Local/Temp/akg-bak-r28'
const T = (p) => join(ROOT, p)
const TSX = join(ROOT, 'node_modules/tsx/dist/cli.mjs')

mkdirSync(BAK, { recursive: true })

const TARGETS = {
  'markdown-check.ts': 'packages/shared/src/markdown-check.ts',
  'knowledge-service.ts': 'packages/core/src/services/knowledge-service.ts',
  'question-repo.ts': 'packages/core/src/repositories/question-repo.ts',
  'import-service.ts': 'packages/core/src/services/import-service.ts',
  'batch.ts': 'apps/server/src/batch.ts',
  'routes.ts': 'apps/server/src/routes.ts',
  'mcp-server.ts': 'apps/mcp/src/server.ts',
}

for (const [name, rel] of Object.entries(TARGETS)) {
  const bakPath = join(BAK, name)
  try {
    readFileSync(bakPath)
  } catch {
    copyFileSync(T(rel), bakPath)
    console.log(`备份 ${name}`)
  }
}

const TESTS = {
  unit: 'scripts/test-markdown-check.ts',
  parity: 'scripts/verify-md-parity.mjs',
  api: 'apps/mcp/verify-r28-api.mjs',
}

function runTest(file) {
  try {
    const stdout = execFileSync(process.execPath, [TSX, file], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const m = stdout.match(/总计 (\d+) 项：✅ (\d+) \/ ❌ (\d+)/)
    return { crashed: false, failed: m ? Number(m[3]) : -1, line: m ? m[0] : '(无总计行)' }
  } catch (e) {
    const stdout = String(e.stdout ?? '')
    const stderr = String(e.stderr ?? '')
    const m = stdout.match(/总计 (\d+) 项：✅ (\d+) \/ ❌ (\d+)/)
    return {
      crashed: !m,
      failed: m ? Number(m[3]) : -1,
      line: m
        ? m[0]
        : `stdout尾: ${stdout.trim().split('\n').slice(-1)[0] ?? '(空)'} | stderr: ${stderr.trim().split('\n').slice(0, 2).join(' / ')}`,
    }
  }
}

const MUTATIONS = {
  // ── 体检器本身 ──
  M1: {
    file: 'markdown-check.ts',
    desc: 'katex 改回 throwOnError:false（语法错永远不会被检出）',
    find: /throwOnError: true,/,
    repl: 'throwOnError: false,',
    expect: ['unit', 'parity', 'api'],
  },
  M2: {
    file: 'markdown-check.ts',
    desc: '结构性错误（块未闭合/围栏/表格 |）全部降级为 warning（不再阻断 ok）',
    find: /k === 'math-parse' \|\|\r?\n\s*k === 'math-unclosed' \|\|\r?\n\s*k === 'fence-unclosed' \|\|\r?\n\s*k === 'math-table-pipe'/,
    repl: "k === 'math-parse'",
    expect: ['unit', 'api'],
  },
  M3: {
    file: 'markdown-check.ts',
    desc: '空行不重置「上一行」→ 公式块前误报「缺空行」',
    find: /\n    lastNonEmpty = rawLine\.trim\(\) === '' \? '' : rawLine\r?\n  \}/,
    repl: "\n    if (rawLine.trim() !== '') lastNonEmpty = rawLine\n  }",
    // 误报的 warning 会顺着 mdCheckOf 传到批量响应里（有 warning 就挂 md_check），
    // 所以 api 也跟着红是**正确耦合**，不是断言写错了。
    expect: ['unit', 'api'],
  },
  M4: {
    file: 'markdown-check.ts',
    desc: '不再检测「表格单元格里公式含裸 |」（公式会被切断）',
    find: /\} else if \(tableRow && tex\.replace\(\/\\\\\\\|\/g, ''\)\.includes\('\|'\)\) \{/,
    repl: '} else if (false) {',
    expect: ['unit', 'parity'],
  },
  M5: {
    file: 'markdown-check.ts',
    desc: '不再跳过代码围栏内容（围栏里的 $ 被当公式）',
    find: /    if \(fence\) \{\r?\n      const close = FENCE_CLOSE_RE/,
    repl: '    if (false) {\n      const close = FENCE_CLOSE_RE',
    expect: ['unit'],
  },
  M6: {
    file: 'markdown-check.ts',
    desc: '不清掉 katex 报错里的组合下划线（模型看到乱码）',
    find: /const msg = raw\.replace\(\/\\u0332\/g, ''\)/,
    repl: 'const msg = raw',
    expect: ['unit'],
  },
  // ── 写路径 ──
  M7: {
    file: 'knowledge-service.ts',
    desc: 'create() 不再返回 md_check',
    find: /return \{ \.\.\.created, md_check: checkContentMarkdown\(persisted\.content\) \}/,
    repl: 'return created',
    expect: ['unit', 'api'],
  },
  M8: {
    file: 'knowledge-service.ts',
    desc: 'update() 无论有没有动正文都返回 md_check',
    find: /if \(effective\.content === undefined\) return updated/,
    repl: 'if (false) return updated',
    expect: ['unit', 'api'],
  },
  M9: {
    file: 'knowledge-service.ts',
    desc: 'detail() 不再返回 md_check（读侧无法复查）',
    find: /      md_check: checkContentMarkdown\(knowledge\.content\),\r?\n/,
    repl: '',
    expect: ['unit', 'api'],
  },
  M10: {
    file: 'question-repo.ts',
    desc: '题目 update() 不再返回 md_check',
    find: /return touched\r?\n\s*\? \{ \.\.\.updated, md_check: checkMarkdownFields\(markdownFieldsOf\(updated\)\) \}\r?\n\s*: updated/,
    repl: 'return updated',
    expect: ['unit', 'api'],
  },
  M11: {
    file: 'import-service.ts',
    desc: '导入不再汇总 md_errors',
    find: /if \(k\.md_check && !k\.md_check\.ok\) \{/,
    repl: 'if (false) {',
    expect: ['unit'],
  },
  // ── 传输层 ──
  M12: {
    file: 'batch.ts',
    desc: '批量结果不再挂 md_check',
    find: /  return \{ md_check: md \}/,
    repl: '  return {}',
    expect: ['api'],
  },
  M13: {
    file: 'routes.ts',
    desc: 'minimal 裁剪时丢掉 md_check',
    find: /      if \(r\.md_check !== undefined\) out\.md_check = r\.md_check\r?\n/,
    repl: '',
    expect: ['api'],
  },
  M14: {
    file: 'mcp-server.ts',
    desc: 'MCP minimal 模式不回 md_check（AI 永远看不到体检结果）',
    find: /            md_check: r\.md_check,\r?\n/,
    repl: '',
    expect: ['api'],
  },
}

const which = process.argv[2]
if (!which || !MUTATIONS[which]) {
  console.log('用法: node scripts/mutate-r28.mjs <' + Object.keys(MUTATIONS).join('|') + '>')
  process.exit(1)
}
const m = MUTATIONS[which]
const src = T(TARGETS[m.file])
const original = readFileSync(join(BAK, m.file), 'utf8')
const mutated = original.replace(m.find, m.repl)
if (mutated === original) {
  console.log(`❌ 变异 ${which} 的模式没匹配上，脚本本身有问题（先修脚本再谈结论）`)
  process.exit(1)
}
writeFileSync(src, mutated, 'utf8')
console.log(`注入 ${which}: ${m.desc}`)
try {
  let ok = true
  for (const [key, file] of Object.entries(TESTS)) {
    const r = runTest(file)
    const shouldRed = m.expect.includes(key)
    if (r.crashed) {
      console.log(`  ❌ ${key} 崩溃（不是干净变红）: ${r.line}`)
      ok = false
    } else if (shouldRed && r.failed <= 0) {
      console.log(`  ❌ ${key} 仍然全绿 —— 测试没抓住这个 bug`)
      ok = false
    } else if (!shouldRed && r.failed > 0) {
      console.log(`  ⚠️  ${key} 也红了（非预期）: ${r.line}`)
      ok = false
    } else {
      console.log(`  ✅ ${key} ${shouldRed ? '干净变红 ' + r.line : '保持全绿 ' + r.line}`)
    }
  }
  console.log(ok ? `\n${which} 通过` : `\n${which} 未通过`)
} finally {
  writeFileSync(src, original, 'utf8')
  console.log(`已还原 ${m.file}`)
}
