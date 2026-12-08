// normalizeLatex 单元测试（纯函数，不调 API）
// 用 charCode 构造反斜杠，避免转义歧义。
import { normalizeLatex } from '../../packages/core/src/llm/explain-prompt.js'

const B = String.fromCharCode(92) // 单个反斜杠 \
let pass = 0, fail = 0
function eq(actual: string, expected: string, msg: string) {
  if (actual === expected) { pass++; console.log('  ok', msg) }
  else { fail++; console.log('  FAIL', msg, '| got:', JSON.stringify(actual), '| exp:', JSON.stringify(expected)) }
}

// 双反斜杠命令 → 单反斜杠
eq(normalizeLatex(B + B + 'lim'), B + 'lim', '双反斜杠 lim 收敛为单')
eq(normalizeLatex(B + B + 'frac'), B + 'frac', '双反斜杠 frac 收敛')
eq(normalizeLatex(B + B + 'varepsilon'), B + 'varepsilon', '双反斜杠 varepsilon 收敛')
// 三反斜杠也收敛
eq(normalizeLatex(B + B + B + 'alpha'), B + 'alpha', '三反斜杠收敛为单')
// 单反斜杠保持不变
eq(normalizeLatex(B + 'lim'), B + 'lim', '单反斜杠不变')
// 行尾双空格硬换行不受影响
eq(normalizeLatex('第一行  ' + String.fromCharCode(10) + '第二行'), '第一行  ' + String.fromCharCode(10) + '第二行', '行尾双空格不误伤')
// 纯文本
eq(normalizeLatex('普通文本'), '普通文本', '纯文本不变')
// 反斜杠后非字母不处理
eq(normalizeLatex(B + B + ' x'), B + B + ' x', '后接非字母不处理')

console.log(`[test-latex] ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
