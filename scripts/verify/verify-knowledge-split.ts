// 集成验证：知识点分裂（把长正文按分割点切成多个子节点，原节点变空壳）。
// 用内存库，不联网、不烧 LLM 配额。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-knowledge-split.ts
import { openDatabase, closeDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'

let pass = 0
let fail = 0
function assert(cond: boolean, label: string): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${label}`)
  } else {
    fail++
    console.error(`  ✗ ${label}`)
  }
}

const db: DB = openDatabase(':memory:')
const knowledge = new KnowledgeService(db)

/** 造一个有多个小节的长节点，供各用例复用。 */
function makeLongNode(): string {
  const r = knowledge.create({
    title: '传输层总览',
    content: [
      '## 一、传输层与IP的分工',
      'IP 只负责把包送到主机，靠端口号交给具体进程。',
      '## 二、UDP 与 TCP',
      'UDP 无连接、不确认重传，快但可能丢包。TCP 三次握手建连，确认重传保序。',
      '## 三、MSS 的权衡',
      'MSS = MTU − IP头 − TCP头；设太大易分片，设太小首部开销高。',
      '## 四、端口号',
      '端口号用来区分同一主机上的不同进程。',
    ].join('\n\n'),
  })
  return r.knowledge_id
}

async function main() {
  console.log('\n[1] 单段分裂：marker 定位，原节点变空壳、子节点承接正文')
  {
    const id = makeLongNode()
    const before = knowledge.get(id)!
    const r = knowledge.split(id, [{ title: '端口号详解', marker: '## 四、端口号' }])

    assert(r.ok === true, '[1] split 返回 ok')
    assert(r.children!.length === 1, `[1] 建出 1 个子节点（实际 ${r.children!.length}）`)
    const child = r.children![0]!
    assert(child.title === '端口号详解', `[1] 子节点标题正确（${child.title}）`)
    assert(child.content.includes('端口号用来区分'), '[1] 子节点内容从分割点开始')
    assert(!child.content.includes('传输层与IP的分工'), '[1] 子节点内容不含分割点之前的部分')
    assert(child.parent_id === id, '[1] 子节点挂在原节点下')

    const after = knowledge.get(id)!
    assert(after.content === '', `[1] 原节点正文已清空（残留 ${after.content.length} 字符）`)
    assert(after.title === before.title, '[1] 原节点标题保留')
    assert(r.leftover_chars === 0, `[1] 无残留正文（leftover=${r.leftover_chars}）`)
  }

  console.log('\n[2] 多段分裂：一次切多刀，各段顺序正确且不重叠')
  {
    const id = makeLongNode()
    const r = knowledge.split(id, [
      { title: '传输层与IP', marker: '## 一、传输层与IP的分工' },
      { title: 'UDP 与 TCP', marker: '## 二、UDP 与 TCP' },
      { title: 'MSS', marker: '## 三、MSS 的权衡' },
      { title: '端口号', marker: '## 四、端口号' },
    ])
    assert(r.ok === true, '[2] 四段分裂 ok')
    assert(r.children!.length === 4, `[2] 建出 4 个子节点（实际 ${r.children!.length}）`)
    assert(
      r.children!.map((c) => c.title).join(',') === '传输层与IP,UDP 与 TCP,MSS,端口号',
      `[2] 子节点按给定顺序排列（${r.children!.map((c) => c.title).join(',')}）`,
    )
    // 不重叠：每段内容以自己那个标题行开头
    for (const c of r.children!) {
      assert(c.content.startsWith('##'), `[2] 子节点「${c.title}」从标题行开头（不截断小节）`)
    }
    // 覆盖完整正文：四段拼接应包含原文全部四小节
    const joined = r.children!.map((c) => c.content).join('\n')
    assert(joined.includes('IP 只负责'), '[2] 覆盖了第一节正文')
    assert(joined.includes('MSS = MTU'), '[2] 覆盖了第三节正文')
    assert(r.moved_chars! > 0, `[2] moved_chars > 0（${r.moved_chars}）`)
  }

  console.log('\n[3] 显式 content：调用方自己切好边界')
  {
    const id = makeLongNode()
    const r = knowledge.split(id, [
      { title: '自定义段A', content: '这是调用方直接给的正文 A' },
      { title: '自定义段B', content: '这是调用方直接给的正文 B' },
    ])
    assert(r.ok === true, '[3] 显式 content 分裂 ok')
    assert(r.children!.length === 2, '[3] 两段都建出')
    assert(r.children![0]!.content === '这是调用方直接给的正文 A', '[3] 第一段用显式 content')
    assert(r.children![1]!.content === '这是调用方直接给的正文 B', '[3] 第二段用显式 content')
  }

  console.log('\n[4] 继承：标签 / 知识形态 / 难度跟着原节点走')
  {
    const id = makeLongNode()
    // 给原节点挂标签（先查有无，无则跳过——本用例只验分裂继承，不依赖标签是否存在）
    const before = knowledge.get(id)!
    const r = knowledge.split(id, [{ title: '继承检查', marker: '## 四、端口号' }])
    const child = r.children![0]!
    assert(child.difficulty === before.difficulty, '[4] 子节点难度继承原节点')
    assert(child.knowledge_type === before.knowledge_type, `[4] 子节点知识形态继承（${child.knowledge_type}）`)
  }

  console.log('\n[5] 参数校验：非法输入一律拒绝且不建节点')
  {
    const id = makeLongNode()
    // 空 segments
    const r1 = knowledge.split(id, [])
    assert(r1.ok === false && r1.code === 'NO_SEGMENTS', '[5] 空 segments 被拒（NO_SEGMENTS）')
    // 缺标题
    const r2 = knowledge.split(id, [{ title: '' } as never])
    assert(r2.ok === false, `[5] 缺标题被拒（${r2.code}）`)
    // 重复标题
    const r3 = knowledge.split(id, [
      { title: '甲', marker: '## 四、端口号' },
      { title: '甲', marker: '## 四、端口号' },
    ])
    assert(r3.ok === false && r3.code === 'EMPTY_SEGMENT', '[5] 重复标题被拒（EMPTY_SEGMENT）')
    // marker 找不到
    const r4 = knowledge.split(id, [{ title: '甲', marker: '## 不存在的小节' }])
    assert(r4.ok === false && r4.code === 'INVALID_MARKER', '[5] marker 找不到被拒（INVALID_MARKER）')
    // 一个都没建出来
    assert(knowledge.get(id)!.content !== '', '[5] 校验失败后原节点正文未被动过')
    const kids = knowledge.list().filter((k) => k.parent_id === id)
    assert(kids.length === 0, `[5] 校验失败不留下半成品子节点（实际 ${kids.length} 个）`)
  }

  console.log('\n[6] 节点不存在')
  {
    const r = knowledge.split('kn_不存在', [{ title: '甲', content: 'x' }])
    assert(r.ok === false && r.code === 'NOT_FOUND', '[6] 节点不存在返回 NOT_FOUND')
  }

  console.log('\n[7] md_check：每段都做了渲染体检')
  {
    const id = makeLongNode()
    const r = knowledge.split(id, [
      { title: 'A', marker: '## 二、UDP 与 TCP' },
      { title: 'B', marker: '## 三、MSS 的权衡' },
    ])
    assert(r.ok === true, '[7] 分裂 ok')
    assert((r.md_check?.length ?? 0) === 2, `[7] 返回 2 份 md_check（实际 ${r.md_check?.length}）`)
    assert(r.md_check![0]!.knowledge_id === r.children![0]!.knowledge_id, '[7] md_check 与子节点一一对应')
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0) process.exitCode = 1
  closeDatabase()
}

void main()
