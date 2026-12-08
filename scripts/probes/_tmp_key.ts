import { mergeKey, childOverlap } from '../../packages/core/src/ingest/knowledge-merge.js'
const a = ['局域网的基本概念和体系结构', '以太网与 IEEE 802.3', 'IEEE 802.11 无线局域网']
const b = ['Cerf & Kahn的互联网体系结构', 'ATM与MPLS']
console.log('新:', a.map((x) => `${x} → "${mergeKey(x)}"`))
console.log('旧:', b.map((x) => `${x} → "${mergeKey(x)}"`))
console.log('overlap =', childOverlap(new Set(a.map(mergeKey)), new Set(b.map(mergeKey))))
