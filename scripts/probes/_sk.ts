import { questionSkeleton } from '../../packages/core/src/question-normalize.js'
const cases: Array<[string, string]> = [
  ['f(x)=3x^2-\\int_0^2 f(x)dx-2', 'f(x)=5x^2-\\int_0^2 f(x)dx-2'],
  ['\\dfrac{1}{2}x', '\\frac{1}{2}x'],
  ['（x+y）^2', '(x+y)^2'],
  ['求极限 $x \\to 0$ 时的值。', '求极限 $x \\to 1$ 时的值'],
  ['设 $a \\leqslant 3$', '设 $a \\le 3$'],
  ['1.5 倍的函数值', '1.5 倍的函数值'],
]
for (const [a, b] of cases) {
  const sa = questionSkeleton(a), sb = questionSkeleton(b)
  console.log(`${sa === sb ? '相同' : '不同'}  ${JSON.stringify(a).slice(0, 46)}`)
  if (sa !== sb) { console.log('    A→', sa); console.log('    B→', sb) }
}
