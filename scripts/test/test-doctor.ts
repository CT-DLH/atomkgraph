// 知识点体检（kg-doctor）测试：用内存库构造每一类问题，钉住分级规则。
// 运行：npx tsx scripts/test-doctor.ts

import { openDatabase, KnowledgeService, scanDoctor, textSimilarity } from '../../packages/core/src/index.js'

function assert(cond: unknown, msg: string): void {
  if (cond) return
  console.log(`✗ ${msg}`)
  throw new Error(`断言失败: ${msg}`)
}
function eq(msg: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    console.log(`✗ ${msg}（期望 ${e}，实际 ${a}）`)
    throw new Error(`断言失败: ${msg}（期望 ${e}，实际 ${a}）`)
  }
}

const A = '差错控制是数据链路层的功能之一，包括检错和纠错两种方式。检错利用冗余码发现传输错误，' +
  '纠错则进一步定位并纠正错误。常用的检错编码有奇偶校验码和循环冗余码 CRC，后者检错能力强，' +
  '在局域网中被广泛使用。'
const B = '帧同步指的是接收方如何从比特流中识别出一个帧的起止位置。常用的方法有字节填充法和零比特填充法，' +
  '前者用转义字符区分数据与定界符，后者在连续五个一之后插入一个零，避免与帧定界标志冲突。'
const C = '奈氏准则指出，在理想低通信道中，为了避免码间串扰，码元的传输速率有上限，等于信道带宽的两倍。' +
  '若每个码元携带 log2V 个比特，则极限数据率为两倍带宽乘以 log2V。它只考虑带宽，不考虑噪声。'
const D = '本章介绍物理层的基本概念，包括数据通信系统的组成、码元与信道的概念、奈氏准则与香农定理，' +
  '以及编码调制和传输介质。重点是两个定理的适用条件和计算方法，难点是码元速率与信息速率的换算。'
const E = '本章介绍网络层的功能，包括路由选择、拥塞控制和网际互连。重点是 IP 地址的分类与子网划分，' +
  '以及常见的路由算法。难点是子网掩码的计算与路由聚合，需要多做练习来熟悉。'
const F = '香农定理给出有噪声信道的极限数据率：带宽乘以 log2(1+S/N)。它说明信噪比越高、' +
  '可用的极限速率越大，与具体的调制方式无关。实际系统只能逼近而不能达到这个上限。'

const db = openDatabase(':memory:')
const ks = new KnowledgeService(db)
const now = new Date().toISOString()

const root = ks.create({ title: '计算机网络', content: '本图谱的根节点。' })
const phy = ks.create({ title: '物理层', content: '物理层导读。', parent_id: root.knowledge_id })
const dll = ks.create({ title: '数据链路层', content: '数据链路层导读。', parent_id: root.knowledge_id })

// 父子同名：分组层「中继器」下面又有一个叶子「中继器」
const repContainer = ks.create({
  title: '中继器',
  content: '中继器是最简单的网络互连设备。',
  parent_id: phy.knowledge_id,
})
ks.create({
  title: '中继器',
  content: '中继器工作在物理层，对衰减的信号进行整形放大后再转发，不改变帧的内容。',
  parent_id: repContainer.knowledge_id,
})

// 同父同名（内容一致）：确定的重复
ks.create({ title: '差错控制', content: A, parent_id: dll.knowledge_id })
ks.create({ title: '差错控制', content: A, parent_id: dll.knowledge_id })

// 标题不同但正文完全一致：最容易漏的一类
ks.create({ title: '帧同步', content: B, parent_id: dll.knowledge_id })
ks.create({ title: '帧定界', content: B, parent_id: dll.knowledge_id })

// 跨父同名 + 正文一致：疑似重复
ks.create({ title: '奈氏准则', content: C, parent_id: phy.knowledge_id })
ks.create({ title: '奈氏准则', content: C, parent_id: dll.knowledge_id })

// 跨父同名 + 正文不同：合法同名（每章小结）
ks.create({ title: '本章小结', content: D, parent_id: phy.knowledge_id })
ks.create({ title: '本章小结', content: E, parent_id: dll.knowledge_id })

// 括注差异也算同名
ks.create({ title: '香农定理', content: E, parent_id: phy.knowledge_id })
ks.create({
  title: '香农定理（Shannon Theorem）',
  content: F,
  parent_id: dll.knowledge_id,
})

// 坏节点：父被软删，子还在（历史脚本留下的形态；面板 JOIN 会让它凭空消失）
const gone = ks.create({ title: '已删分组', content: '分组导读。', parent_id: root.knowledge_id })
ks.create({ title: '留下的子节点', content: '父被删了但我还活着，内容足够长以便不被当成空叶子。', parent_id: gone.knowledge_id })
db.prepare('UPDATE knowledge SET deleted_at = ? WHERE knowledge_id = ?').run(now, gone.knowledge_id)

// 坏节点：父链成环（只能绕过 service 直接改库，服务层会拦）
const cyc = ks.create({ title: '成环节点', content: '这个节点的父指向它自己。', parent_id: root.knowledge_id })
db.prepare('UPDATE knowledge SET parent_id = ? WHERE knowledge_id = ?').run(cyc.knowledge_id, cyc.knowledge_id)

// 空叶子
ks.create({ title: '空节点', content: '', parent_id: root.knowledge_id })

const rep = scanDoctor(db)
const find = (key: string) => rep.duplicateGroups.find((g) => g.key === key)

// 1-1 同父同名：判 actionable，且相似度能区分「该合并」还是「该改名」
const ctrl = find('差错控制')
eq('1-1 同父同名是 actionable', ctrl?.level, 'actionable')
eq('1-1 同父同名相似度为 1', ctrl?.similarity, 1)
eq('1-1 组里有 2 个节点', ctrl?.nodes.length, 2)

// 1-2 父子同名：既不是同父，也不是普通跨父
eq('1-2 父子同名是 nested', find('中继器')?.level, 'nested')

// 1-3 跨父同名 + 正文一致 → suspicious
eq('1-3 跨父同名且正文一致是 suspicious', find('奈氏准则')?.level, 'suspicious')

// 1-4 跨父同名 + 正文不同 → info（每章小结是合法的）
eq('1-4 跨父同名但正文不同的是 info', find('本章小结')?.level, 'info')

// 1-5 括注要剥掉：否则「香农定理」和「香农定理（Shannon Theorem）」永远配不上
eq('1-5 括注不影响同名判定', find('香农定理')?.level, 'info')

// 1-6 标题不同但正文相同 → 必须出现在 nearDuplicates 里
const near = rep.nearDuplicates.find(
  (p) =>
    (p.a.title === '帧同步' && p.b.title === '帧定界') ||
    (p.a.title === '帧定界' && p.b.title === '帧同步'),
)
assert(near !== undefined, '1-6 标题不同但正文相同要报出来')
eq('1-6 相似度为 1', near?.similarity, 1)

// 1-6b 除了这一对，不该再有别的「标题不同但正文相同」（夹具里每段正文都是唯一的）
eq(
  '1-6b 正文重合只报这一对',
  rep.nearDuplicates.map((p) => [p.a.title, p.b.title].sort().join('~')).sort(),
  ['帧同步~帧定界'],
)

// 1-7 坏节点：父已软删 / 父链成环
const brokenChild = rep.broken.find((b) => b.title === '留下的子节点')
eq('1-7 父已软删要被发现', brokenChild?.reason, 'parent-deleted')
eq('1-7 成环要被发现', rep.broken.find((b) => b.title === '成环节点')?.reason, 'cycle')

// 1-8 空叶子
eq('1-8 空叶子要被发现', rep.emptyLeaves.map((n) => n.title), ['空节点'])

// 1-9 路径要能直接定位（否则报告里只有 id，人还得自己去搜）
const leaf = rep.nearDuplicates.flatMap((p) => [p.a, p.b]).find((n) => n.title === '帧同步')
eq('1-9 路径从根开始', leaf?.path, ['计算机网络', '数据链路层', '帧同步'])

// 1-10 已删节点不参与统计
eq('1-10 已删分组不算同名', find('已删分组'), undefined)

// 1-11 相似度函数本身：无重合要接近 0，不能因为标点/空白抖动
assert(textSimilarity(D, E) < 0.2, '1-11 不相干的正文相似度应很低')
eq('1-11 自身比较为 1', textSimilarity(D, D), 1)

console.log(
  `\n体检：${rep.counts.nodes} 节点 · 同名 ${rep.counts.duplicateGroups} 组 · 正文重合 ${rep.counts.nearDuplicates} 对 · 坏节点 ${rep.counts.broken} 个 · 空叶子 ${rep.counts.emptyLeaves} 个`,
)
db.close()
console.log('✅ 体检测试全部通过')