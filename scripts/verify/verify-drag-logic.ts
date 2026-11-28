// 验证拖拽的同级判断与 before/after 判定逻辑。
// 这段是纯逻辑，不依赖浏览器，可以用同样的规则重算一遍来对照。
let PASS = 0, FAIL = 0
const ok = (c: boolean, label: string) => {
  if (c) { PASS++; console.log(`  ✓ ${label}`) } else { FAIL++; console.log(`  ✗ ${label}`) }
}

/** 复刻组件里的判断：同 parent_id 才允许，且不能是自己。 */
function canDrop(
  src: { id: string; parentId: string | null } | null,
  dst: { id: string; parentId: string | null },
): boolean {
  if (!src) return false
  if (src.id === dst.id) return false
  return src.parentId === dst.parentId
}

/** 复刻「鼠标在上半区 = before」的判定。 */
function dropSide(clientY: number, rectTop: number, height: number): 'before' | 'after' {
  return clientY - rectTop < height / 2 ? 'before' : 'after'
}

console.log('='.repeat(70))
console.log('A. 同级判断')
console.log('='.repeat(70))
ok(canDrop({ id: 'a', parentId: 'p1' }, { id: 'b', parentId: 'p1' }), '同父 → 允许')
ok(!canDrop({ id: 'a', parentId: 'p1' }, { id: 'b', parentId: 'p2' }), '不同父 → 禁止')
ok(!canDrop({ id: 'a', parentId: null }, { id: 'b', parentId: null }) === false,
   '两个顶层节点（parent 都是 null）→ 允许')
ok(canDrop({ id: 'a', parentId: null }, { id: 'b', parentId: null }), '顶层之间可排序')
ok(!canDrop({ id: 'a', parentId: null }, { id: 'b', parentId: 'p1' }), '顶层拖到子级 → 禁止')
ok(!canDrop({ id: 'a', parentId: 'p1' }, { id: 'b', parentId: null }), '子级拖到顶层 → 禁止')
ok(!canDrop({ id: 'a', parentId: 'p1' }, { id: 'a', parentId: 'p1' }), '拖到自己 → 禁止')
ok(!canDrop(null, { id: 'b', parentId: 'p1' }), '没有拖拽源 → 禁止')

console.log()
console.log('='.repeat(70))
console.log('B. before / after 判定（节点高 24px）')
console.log('='.repeat(70))
const H = 24
ok(dropSide(100, 100, H) === 'before', '落在顶边 → before')
ok(dropSide(104, 100, H) === 'before', '落在上半区（4px）→ before')
ok(dropSide(111, 100, H) === 'before', '落在中线上方（11px）→ before')
ok(dropSide(112, 100, H) === 'after', '落在中线上（12px）→ after')
ok(dropSide(120, 100, H) === 'after', '落在下半区 → after')
ok(dropSide(123, 100, H) === 'after', '落在底边 → after')

console.log()
console.log('='.repeat(70))
console.log('C. 与后端参数名的对应')
console.log('='.repeat(70))
const body = (side: 'before' | 'after', targetId: string) =>
  side === 'before' ? { before_id: targetId } : { after_id: targetId }
ok('before_id' in body('before', 'x'), 'before → { before_id }')
ok('after_id' in body('after', 'x'), 'after → { after_id }')
ok(!('parent_id' in body('after', 'x')), '排序请求不带 parent_id（不动父节点，纯排序）')

console.log(`\n结果：${PASS} 通过 / ${FAIL} 失败`)
process.exit(FAIL ? 1 : 0)
