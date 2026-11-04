// R27 UI 变异测试：把 bug 注回去，确认浏览器断言真的会红。
// 每个变异：备份已由外部完成 → 注入 → 跑 verify-r27-ui.mjs → 还原。
// 判据：指定的断言编号必须出现 ❌，且**脚本不崩**（崩溃式变红会带走后续断言）。
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { basename } from 'node:path'

const BAK = 'C:/Users/30520/AppData/Local/Temp/akg-bak-r27ui'
const APP = 'apps/web/src/App.tsx'
const REL = 'apps/web/src/components/KnowledgeRelations.tsx'
const LKP = 'apps/web/src/components/ReferenceLookup.tsx'

const MUTANTS = {
  // U1：详情页不渲染关系面板 → [1] 红
  U1: {
    file: APP,
    from: /            <KnowledgeRelations[\s\S]*?\/>\r?\n/,
    to: '            {/* MUTATION-U1 */}\r\n',
    expect: ['[1]'],
  },
  // U2：改类型不发请求（只在本地转） → [5] 红（后端不变）
  U2: {
    file: REL,
    from: /      await api\.updateRelation\(r\.relation_id, \{ relation_type: next \}\)\r?\n/,
    to: '      // MUTATION-U2 不发请求\n',
    expect: ['[5]'],
  },
  // U3：翻转只传一个端点（后端应拒绝或终态不对） → [6] 红
  U3: {
    file: REL,
    from: /        source_id: r\.target_id,\r?\n        target_id: r\.source_id,\r?\n/,
    to: '        source_id: r.target_id,\n',
    expect: ['[6]'],
  },
  // U5：详情页不渲染文献查重 → [10] 红
  U5: {
    file: APP,
    from: /            <ReferenceLookup[\s\S]*?\/>\r?\n/,
    to: '            {/* MUTATION-U5 */}\r\n',
    expect: ['[10]'],
  },
  // U6：查询后不显示结果 → [11] 红
  U6: {
    file: LKP,
    from: /      setResult\(await api\.searchReferences\(\{ q: term, limit: 20 \}\)\)\r?\n/,
    to: '      setResult(null)\n',
    expect: ['[11]', '[13]'],
  },
  // U4（删除跳过两段式）在循环外单独做：它的注入点与还原方式与其它变异不同。
}

const runVerify = () => {
  try {
    const out = execSync('node node_modules/tsx/dist/cli.mjs scripts/verify-r27-ui.mjs', {
      encoding: 'utf8',
      timeout: 240000,
    })
    return out
  } catch (e) {
    return String(e.stdout ?? '') + String(e.message ?? '')
  }
}

const restore = (f) => copyFileSync(`${BAK}/${basename(f)}`, f)

let failed = 0
for (const [name, m] of Object.entries(MUTANTS)) {
  if (name === 'U4') continue // 判据另做（见下）
  const src = readFileSync(m.file, 'utf8')
  const next = src.replace(m.from, m.to)
  if (next === src) {
    console.log(`⚠️ ${name}: 模式未匹配（正则与文件不符），跳过`)
    failed++
    continue
  }
  writeFileSync(m.file, next)
  const out = runVerify()
  const reds = [...out.matchAll(/❌ (\[\d+[a-z]?\])/g)].map((x) => x[1])
  const crashed = !out.includes('总计') && !out.includes('通过')
  const ok = !crashed && m.expect.every((e) => reds.includes(e))
  console.log(
    `${ok ? '✅' : '❌'} ${name}: 期望 ${m.expect.join('/')} 变红；实际红=${reds.join(',') || '（无）'}${crashed ? ' ⚠️脚本崩了' : ''}`,
  )
  if (!ok) failed++
  restore(m.file)
}

// U4 单独做：删除按钮跳过两段式，一键直接删 → [7] 红
// （KnowledgeRelations.tsx 是 LF 行尾，与 App.tsx 的 CRLF 不同——正则两边都要容忍）
{
  const src = readFileSync(REL, 'utf8')
  const next = src.replace(
    /onClick=\{\(\) => setConfirmId\(r\.relation_id\)\}/,
    'onClick={() => void remove(r)}',
  )
  if (next === src) {
    console.log('⚠️ U4: 模式未匹配，跳过')
    failed++
  } else {
    writeFileSync(REL, next)
    const out = runVerify()
    const reds = [...out.matchAll(/❌ (\[\d+[a-z]?\])/g)].map((x) => x[1])
    const crashed = !out.includes('总计') && !out.includes('通过')
    const ok = !crashed && reds.includes('[7]')
    console.log(
      `${ok ? '✅' : '❌'} U4: 期望 [7] 变红；实际红=${reds.join(',') || '（无）'}${crashed ? ' ⚠️脚本崩了' : ''}`,
    )
    if (!ok) failed++
    restore(REL)
  }
}

// 还原校验
for (const f of [APP, REL, LKP]) {
  const base = basename(f)
  const same = readFileSync(f, 'utf8') === readFileSync(`${BAK}/${base}`, 'utf8')
  if (!same) {
    console.log(`⚠️ ${f} 未还原，强制恢复`)
    restore(f)
    failed++
  }
}
console.log(failed === 0 ? '\n全部 UI 变异通过' : `\n${failed} 个变异有问题`)
process.exit(failed === 0 ? 0 : 1)
