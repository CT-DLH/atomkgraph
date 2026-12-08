// 讲解模板单测：类型匹配 + 父节点综述 + 提示渲染
import { pickTemplate, renderTemplateHint, TEMPLATES } from '../../packages/core/src/llm/explain-templates.js'

let pass = 0, fail = 0
function assert(c: boolean, m: string) {
  if (c) { pass++; console.log('  ok', m) }
  else { fail++; console.log('  FAIL', m) }
}

// 1) 各类型匹配到对应模板
assert(pickTemplate('fact', false).id === 'fact', 'fact → 事实型')
assert(pickTemplate('mechanism', false).id === 'mechanism', 'mechanism → 机制型')
assert(pickTemplate('derivation', false).id === 'derivation', 'derivation → 推导型')
assert(pickTemplate('argument', false).id === 'argument', 'argument → 论证型')

// 2) 有子节点 → 综述型
assert(pickTemplate('fact', true).id === 'overview', '有子节点 → 综述型')
assert(pickTemplate('mechanism', true).id === 'overview', '机制型有子节点也→综述型')

// 3) 提示渲染含「示例」措辞与段标题
const tpl = pickTemplate('derivation', false)
const hint = renderTemplateHint(tpl)
assert(hint.includes('示例'), '提示强调「示例」')
assert(hint.includes('定义') && hint.includes('推导'), '提示含段标题')
assert(hint.includes('可增删') || hint.includes('自由'), '提示允许自由调整')

// 4) 所有模板结构完整
assert(TEMPLATES.every(t => t.sections.length > 0), '每模板至少一段')
assert(TEMPLATES.every(t => t.sections.some(s => s.required)), '每模板至少一个必出段')
assert(TEMPLATES.some(t => t.id === 'overview'), '含综述模板')

console.log(`\n[test-templates] ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
