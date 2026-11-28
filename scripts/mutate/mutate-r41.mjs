// R41 变异测试：备份 → 注入 → 跑测试 → 还原。
// 运行：node scripts/mutate-r41.mjs M1
//
// R41 的核心承诺是「小问有分值、按得分率折算整题对错」。这类逻辑的失败方式全是**静默**的：
// 分值算错、阈值判反、主观小问混进分母、非结构化作答被当成全错……都不会抛异常，
// 只会悄悄把正确判成错误（进而污染 SM-2 掌握度）。所以每条都得有变异兜着。
//
// 判「通过」的标准是**断言干净变红**：脚本不能崩，且必须是「该红的那几个」红
// （跨层耦合导致多红属正确耦合，写进 expect 白名单即可）。
//
// 环境坑（照抄 R26/R28/R29 结论）：
//   ① 仓库文件是 CRLF → 正则一律 `\r?\n`；
//   ② 备份目录用 Windows 绝对路径（Git Bash 的 /tmp 与 node 眼里不是一个地方）；
//   ③ **必须整表达式匹配**，否则多行表达式只换首行会变语法错误（看起来像「干净变红」其实是崩了）；
//   ④ vite 在 Windows 上绑到 [::1]，`127.0.0.1` 连不上 → 探活要试 localhost。

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const ROOT = 'D:/work/project/knowledge_map/atomkgraph'
const BAK = 'C:/Users/30520/AppData/Local/Temp/akg-bak-r41'
const T = (p) => join(ROOT, p)
const TSX = join(ROOT, 'node_modules/tsx/dist/cli.mjs')

mkdirSync(BAK, { recursive: true })

const TARGETS = {
  'subquestions.ts': 'packages/shared/src/subquestions.ts',
  'quiz.ts': 'packages/core/src/quiz.ts',
  'question-repo.ts': 'packages/core/src/repositories/question-repo.ts',
  'routes.ts': 'apps/server/src/routes.ts',
  'mcp-server.ts': 'apps/mcp/src/server.ts',
  'QuestionPanel.tsx': 'apps/web/src/components/QuestionPanel.tsx',
}

// 备份：**已存在就不覆盖**（否则上一轮注入中的状态会被当成原始状态备份下来）。
for (const [name, rel] of Object.entries(TARGETS)) {
  const bakPath = join(BAK, name)
  if (!existsSync(bakPath)) {
    copyFileSync(T(rel), bakPath)
    console.log(`备份 ${name}`)
    continue
  }
  const cur = readFileSync(T(rel), 'utf8')
  const bak = readFileSync(bakPath, 'utf8')
  if (cur !== bak) {
    console.log(
      `⚠️  ${name} 与备份不一致（备份 ${bak.split('\n').length} 行 / 当前 ${cur.split('\n').length} 行）。` +
        '若这是有意修改，请删掉备份目录重跑，否则还原会冲掉它。',
    )
  }
}

const TESTS = {
  unit: 'scripts/test-subquestions.ts',
  api: 'apps/mcp/verify-r29-api.mjs',
  ui: 'scripts/verify-r29-ui.mjs',
}

// UI 需要 dev server：探不到就不跑，并在结论里明说「跳过」。
// vite 在 Windows 上只监听 [::1]，所以 localhost 才是通的（127.0.0.1 会 000）。
let uiAvailable = false
for (const url of [process.env.AKG_WEB, 'http://localhost:5199/', 'http://127.0.0.1:5199/']) {
  if (!url) continue
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) })
    if (r.ok) {
      uiAvailable = true
      break
    }
  } catch {
    /* 换下一个地址 */
  }
}
if (!uiAvailable) console.log('⚠️  web dev server 不可达 → 本轮跳过 ui 断言\n')

function runTest(key, file) {
  if (key === 'ui' && !uiAvailable) return { skipped: true, crashed: false, failed: -1, line: '(跳过)' }
  try {
    const stdout = execFileSync(process.execPath, [TSX, file], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180000,
      env: { ...process.env, AKG_WEB: 'http://localhost:5199/' },
    })
    const m = stdout.match(/总计 (\d+)\/(\d+) 通过/)
    return { crashed: false, failed: m ? Number(m[2]) - Number(m[1]) : -1, line: m ? m[0] : '(无总计行)' }
  } catch (e) {
    const stdout = String(e.stdout ?? '')
    const stderr = String(e.stderr ?? '')
    const m = stdout.match(/总计 (\d+)\/(\d+) 通过/)
    return {
      crashed: !m,
      failed: m ? Number(m[2]) - Number(m[1]) : -1,
      line: m
        ? m[0]
        : `stdout尾: ${stdout.trim().split('\n').slice(-1)[0] ?? '(空)'} | stderr: ${stderr.trim().split('\n').slice(0, 2).join(' / ')}`,
    }
  }
}

const MUTATIONS = {
  M1: {
    file: 'quiz.ts',
    desc: '得分率阈值用 `>` 而不是 `>=`（恰好 60% 被判错）',
    find: /    correct: ratio >= SUB_PASS_RATIO,/,
    repl: '    correct: ratio > SUB_PASS_RATIO,',
    expect: ['unit', 'ui'],
  },
  M2: {
    file: 'quiz.ts',
    desc: '主观小问的分数混进分母（得分率虚低 → 无端判错）',
    find: /  const total = judgeable\.reduce\(\(a, d\) => a \+ d\.score, 0\)/,
    repl: '  const total = details.reduce((a, d) => a + d.score, 0)',
    expect: ['unit', 'api'],
  },
  M3: {
    file: 'quiz.ts',
    desc: '非结构化作答退化成「全判错」（应为「不可判分」）',
    find: /  \} catch \{\r?\n    return null\r?\n  \}/,
    repl: '  } catch {\n    return {}\n  }',
    expect: ['unit', 'api'],
  },
  M4: {
    file: 'subquestions.ts',
    desc: '忽略小问显式分值、一律均分（6/4 变 5/5）',
    find: /  return subs\.map\(\(sq\) => normalizeSubScore\(sq\.score\) \?\? per\)/,
    repl: '  return subs.map(() => per)',
    expect: ['unit', 'api', 'ui'],
  },
  M5: {
    file: 'subquestions.ts',
    desc: 'normalizeSubScore 接受 0（0 分小问把满分压低）',
    find: /  if \(typeof raw === 'number' && Number\.isFinite\(raw\) && raw > 0\) return raw/,
    repl: "  if (typeof raw === 'number' && Number.isFinite(raw)) return raw",
    expect: ['unit'],
  },
  M6: {
    file: 'question-repo.ts',
    desc: '回滚无条件展开 full_score（老快照一回滚就把满分清零）',
    find: /      \.\.\.\(snap\.full_score !== undefined \? \{ full_score: snap\.full_score \} : \{\}\),/,
    repl: '      full_score: snap.full_score,',
    expect: ['unit'],
  },
  M7: {
    file: 'routes.ts',
    desc: '路由层不转发 full_score（service 支持 ≠ 路由转发）',
    find: /\r?\n      full_score: body\.full_score as number \| undefined,/,
    repl: '',
    expect: ['api'],
  },
  M8: {
    file: 'mcp-server.ts',
    desc: 'akg_create_question 的 schema 去掉 full_score（AI 传不进来）',
    find: /        full_score: fullScoreField,\r?\n/,
    repl: '',
    expect: ['api'],
  },
  M9: {
    file: 'QuestionPanel.tsx',
    desc: '全主观小问也当可判分（按钮变「批改」，点了永远判不出）',
    find: /  const subGradable = hasSubs && subs\.some\(isGradableSub\)/,
    repl: '  const subGradable = hasSubs',
    expect: ['ui'],
  },
  M10: {
    file: 'QuestionPanel.tsx',
    desc: '不提交结构化作答（后端解析不出各小问 → 退成不可判分）',
    find: /      const payload = hasSubs \? JSON\.stringify\(subAnswers\) : answer/,
    repl: '      const payload = answer',
    expect: ['ui'],
  },
  M11: {
    file: 'QuestionPanel.tsx',
    desc: '有小问时仍把母题选项渲染成可点选按钮（点了不算，误以为答对）',
    find: /  const isChoice = \(nType === 'single' \|\| nType === 'multiple'\) && opts\.length > 0 && !hasSubs/,
    repl: "  const isChoice = (nType === 'single' || nType === 'multiple') && opts.length > 0",
    expect: ['ui'],
  },
  M12: {
    file: 'QuestionPanel.tsx',
    desc: '客观小问的选项不渲染成可点选按钮（回到 R29 的老毛病）',
    find: /        const pickable = gradable && \(st === 'single' \|\| st === 'multiple'\) && opts\.length > 0/,
    repl: '        const pickable = false',
    expect: ['ui'],
  },
}

const which = process.argv[2]
if (!which || !MUTATIONS[which]) {
  console.log('用法: node scripts/mutate-r41.mjs <' + Object.keys(MUTATIONS).join('|') + '>')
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
    const r = runTest(key, file)
    const shouldRed = m.expect.includes(key)
    if (r.skipped) {
      console.log(`  ⏭  ${key} 跳过（dev server 不可达）`)
      if (shouldRed) ok = false
      continue
    }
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
