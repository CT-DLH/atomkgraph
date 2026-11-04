// R29 变异测试：备份 → 注入 → 跑测试 → 还原。
// 运行：node scripts/mutate-r29.mjs M1
//
// 判「通过」的标准是**断言干净变红**：脚本不能崩（崩溃式红会带走后面几十条断言，
// 失去定位能力），且必须是「该红的那几个脚本」红——别的脚本跟着红说明断言耦合错了。
//
// 环境坑（R26/R28 踩过，照抄结论）：
//   ① 仓库文件是 CRLF，Git Bash 的 sed 看不出来 → 正则一律写 `\r?\n`；
//   ② Git Bash 的 /tmp 与 node 眼里的 /tmp 不是同一路径 → 备份目录写 Windows 绝对路径；
//   ③ **必须整表达式匹配**——只替换多行表达式的首行会把后续行孤立成语法错误，
//      结果是「两个测试脚本一起无输出 exit 1」，看起来像"干净变红"其实是崩了。
//
// UI 那三个变异需要 web dev server；探测不到就跳过（并明说跳过了，不静默算过）。

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const ROOT = 'D:/work/project/knowledge_map/atomkgraph'
const BAK = 'C:/Users/30520/AppData/Local/Temp/akg-bak-r29'
const T = (p) => join(ROOT, p)
const TSX = join(ROOT, 'node_modules/tsx/dist/cli.mjs')

mkdirSync(BAK, { recursive: true })

const TARGETS = {
  'question-normalize.ts': 'packages/core/src/question-normalize.ts',
  'question-repo.ts': 'packages/core/src/repositories/question-repo.ts',
  'quiz-service.ts': 'packages/core/src/services/quiz-service.ts',
  'routes.ts': 'apps/server/src/routes.ts',
  'batch.ts': 'apps/server/src/batch.ts',
  'mcp-server.ts': 'apps/mcp/src/server.ts',
  'QuestionPanel.tsx': 'apps/web/src/components/QuestionPanel.tsx',
}

// 备份：**已存在就不覆盖**（否则上一轮注入中的状态会被当成原始状态备份下来）。
// ⚠️ 但改完组件后必须手动同步备份目录（否则还原会把有意修复冲掉还不报错）——
//    这里加了个内容指纹提示，跑前会打印备份与当前文件的差异行数。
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
const WEB = process.env.AKG_WEB ?? 'http://127.0.0.1:5199/'
let uiAvailable = false
try {
  const r = await fetch(WEB, { signal: AbortSignal.timeout(3000) })
  uiAvailable = r.ok
} catch {
  uiAvailable = false
}
if (!uiAvailable) console.log(`⚠️  web dev server ${WEB} 不可达 → 本轮跳过 ui 断言\n`)

function runTest(key, file) {
  if (key === 'ui' && !uiAvailable) return { skipped: true, crashed: false, failed: -1, line: '(跳过)' }
  try {
    const stdout = execFileSync(process.execPath, [TSX, file], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180000,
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
  // ── 归一纯函数（question-normalize.ts） ──
  M1: {
    file: 'question-normalize.ts',
    desc: 'label 冲突不重编（页面上会出现两个 (1)）',
    find: /  if \(new Set\(shown\)\.size !== shown\.length\) \{/,
    repl: '  if (false) {',
    expect: ['unit', 'api'],
  },
  M2: {
    file: 'question-normalize.ts',
    desc: '未写 type 时默认成 short（凭空改写语义）',
    find: /    if \(typeof x\.type === 'string' && x\.type\.trim\(\)\) sq\.type = normalizeQuestionType\(x\.type\)/,
    repl: '    sq.type = normalizeQuestionType(x.type)',
    expect: ['unit'],
  },
  M3: {
    file: 'question-normalize.ts',
    desc: '小问选项不剥 `A.` 前缀（与母题两套规则，对齐不上）',
    find: /    const options = normalizeOptions\(x\.options\)/,
    repl: '    const options = Array.isArray(x.options) ? (x.options as string[]) : []',
    expect: ['unit'],
  },
  M4: {
    file: 'question-normalize.ts',
    desc: '不再丢弃空 content 的小问（留下的是空壳）',
    find: /    if \(!content\.trim\(\)\) continue\r?\n/,
    repl: '',
    expect: ['unit'],
  },

  // ── 仓库写路径（question-repo.ts） ──
  M5: {
    file: 'question-repo.ts',
    desc: 'create 的 INSERT 不写 sub_questions（落库即丢）',
    find: /        sub_questions: JSON\.stringify\(entity\.sub_questions\),/,
    repl: "        sub_questions: '[]',",
    expect: ['unit', 'api', 'ui'],
  },
  M6: {
    file: 'question-repo.ts',
    desc: 'UPDATE 语句不写 sub_questions（改了不生效）',
    find: /analyses = @analyses, sub_questions = @sub_questions,/,
    repl: 'analyses = @analyses,',
    expect: ['unit', 'api', 'ui'],
  },
  M7: {
    file: 'question-repo.ts',
    desc: '回滚用 `?? []` 兜底（旧快照会把现值清空 —— R25 的老坑）',
    find: /      \.\.\.\(snap\.sub_questions !== undefined \? \{ sub_questions: snap\.sub_questions \} : \{\}\),/,
    repl: '      sub_questions: snap.sub_questions,',
    expect: ['unit'],
  },
  M8: {
    file: 'question-repo.ts',
    desc: '摘要模式整块清空小问（「这题有三个小问」的定位信息消失）',
    find: /    sub_questions: \(q\.sub_questions \?\? \[\]\)\.map\(\(sq\) => \(\{[\s\S]*?\}\)\),\r?\n  \}/,
    repl: '    sub_questions: [],\n  }',
    expect: ['unit', 'api'],
  },

  // ── 判分（quiz-service.ts） ──
  M9: {
    file: 'quiz-service.ts',
    desc: '一题多问改成按母题题型判分（整段作答跟选项字母比 → 永远判错）',
    find: /      \(q\.sub_questions\?\.length \?\? 0\) > 0\r?\n\s*\? gradeAnswer\('short', q\.answer, got\)\r?\n\s*: gradeAnswer\(q\.type, q\.answer, got\)/,
    repl: '      gradeAnswer(q.type, q.answer, got)',
    expect: ['unit', 'api'],
  },
  M10: {
    file: 'quiz-service.ts',
    desc: '不可判分时把 correct 记成 false（「没法判」当「判错」→ 错题率虚高）',
    find: /      correct: graded\.autoGradable \? graded\.correct : null,/,
    repl: '      correct: graded.autoGradable ? graded.correct : false,',
    expect: ['unit', 'api'],
  },

  // ── 传输层 ──
  M11: {
    file: 'routes.ts',
    desc: 'POST /api/questions 不转发 sub_questions（R25 在此丢过 copy_from）',
    find: /\r?\n      sub_questions: body\.sub_questions as never,/,
    repl: '',
    expect: ['api', 'ui'],
  },
  M12: {
    file: 'batch.ts',
    desc: 'questionPatchOf 漏 put sub_questions（批量静默丢失）',
    find: /  put\('sub_questions', op\.sub_questions\)\r?\n/,
    repl: '',
    expect: ['api'],
  },
  M13: {
    file: 'mcp-server.ts',
    desc: 'akg_create_question 的 schema 去掉 sub_questions（AI 传不进来）',
    find: /        sub_questions: subQuestionsField,\r?\n/,
    repl: '',
    expect: ['api'],
  },

  // ── 前端（QuestionPanel.tsx） ──
  M14: {
    file: 'QuestionPanel.tsx',
    desc: '前端不渲染小问列表（特性等于没做）',
    find: /\r?\n          <SubQuestionList subs=\{subs\} \/>/,
    repl: '',
    expect: ['ui'],
  },
  M15: {
    file: 'QuestionPanel.tsx',
    desc: '有小问也当可自动判分（按钮变「批改」，点了永远错）',
    find: /  const autoGradable = nType !== 'short' && !hasSubs/,
    repl: "  const autoGradable = nType !== 'short'",
    expect: ['ui'],
  },
  M16: {
    file: 'QuestionPanel.tsx',
    desc: '母题没有总答案时仍渲染「答案（无）」空块（与各小问答案自相矛盾）',
    find: /            \{\(!hasSubs \|\| q\.answer\.trim\(\)\.length > 0\) && \(/,
    repl: '            {true && (',
    expect: ['ui'],
  },
  M18: {
    file: 'QuestionPanel.tsx',
    desc: '有小问时仍把母题选项渲染成可点选按钮（点了不算，误以为答对了）',
    find: /  const isChoice = \(nType === 'single' \|\| nType === 'multiple'\) && opts\.length > 0 && !hasSubs/,
    repl: "  const isChoice = (nType === 'single' || nType === 'multiple') && opts.length > 0",
    expect: ['ui'],
  },
  M17: {
    file: 'QuestionPanel.tsx',
    desc: '小问的 options 不渲染（选择题小问看不出选项）',
    find: /            \{opts\.length > 0 && \(/,
    repl: '            {false && (',
    expect: ['ui'],
  },
}

const which = process.argv[2]
if (!which || !MUTATIONS[which]) {
  console.log('用法: node scripts/mutate-r29.mjs <' + Object.keys(MUTATIONS).join('|') + '>')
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
