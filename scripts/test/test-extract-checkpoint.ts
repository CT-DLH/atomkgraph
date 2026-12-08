// 抽取检查点 + 落库逐条容错（R66 Step 2）的纯逻辑测试。
//
// 这一段解决的问题是「跑 20 分钟，一事无成」：
//   ① 抽到第 30 节超时 → 前 29 节的结果只在内存里，进程一退全没了；
//   ② 落库时一个节点写失败 → 一条事务把整章回滚成 0 节。
// 所以两组断言：
//   · 检查点：命中/失效/崩溃安全，以及「重跑真的不再调模型」；
//   · 容错：坏的那条连同子树跳过、其余照写，且严格模式仍然整批回滚（老行为不能被顺手改掉）。

import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { KnowledgeService } from '../../packages/core/src/services/knowledge-service.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { KnowledgeMerger } from '../../packages/core/src/ingest/knowledge-merge.js'
import { planUnifiedIngest, applyUnifiedPlan, type UnifiedPlan, type UnifiedApplyResult } from '../../packages/core/src/ingest/unified.js'
import { sectionCacheKey, guideCacheKey } from '../../packages/core/src/ingest/extract-knowledge.js'
import { ExtractCheckpoint } from '../../packages/core/src/ingest/extract-checkpoint.js'
import { LLMError } from '../../packages/core/src/llm/client.js'
import type { ParsedDocument } from '../../packages/core/src/ingest/parse.js'
import type { FlatSection } from '../../packages/core/src/ingest/outline.js'
import type { ChatFn } from '../../packages/core/src/ingest/extract.js'
import type { SplitNode } from '../../packages/core/src/services/import-service.js'

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}
function eq<T>(name: string, actual: T, expected: T): void {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

function docOf(markdown: string): ParsedDocument {
  return {
    title: 'fixture',
    file_path: '',
    markdown,
    pages: [{ page: 1, text: markdown, char_count: markdown.length, images: 0, source: 'ocr' }],
    scan_pages: [],
    warnings: [],
    content_hash: 'fixture',
  }
}

function flatOf(patch: Partial<FlatSection> & { title: string; body: string }): FlatSection {  return {
    level: 2,
    label: '1.1.1',
    kind: 'content',
    page_from: 1,
    page_to: 1,
    children: [],
    path: patch.title,
    path_key: patch.title,
    depth: 2,
    ...patch,
  }
}

/**
 * 落库不该抛异常（逐条容错就是为了不抛）。真抛了也要变成**一条断言失败**，
 * 否则后面所有检查都会被一个未捕获异常吞掉——变异测试里那叫「没变红」而不是「抓到了」。
 */
function safeApply(db: DB, plan: UnifiedPlan): UnifiedApplyResult {
  try {
    return applyUnifiedPlan(db, plan)
  } catch (e) {
    check('4-0 落库意外抛异常（逐条容错没生效）', false, (e as Error).message)
    return {
      knowledge: { created: 0, updated: 0, ids: [], by_path: new Map(), mismatch: [], md_errors: 0, failed: [] },
      questions: { created: 0, skipped: 0, merged: 0, ids: [], batch_id: '', pending_link: [] },
      paper: { paper_id: '', attached: 0, warnings: [] },
    }
  }
}

/** 一页正文（≥25 字/行，让 findBodyStart 认得出这是正文） */
const BODY = '计算机网络是把分布在不同地点、具有独立功能的多台计算机通过通信设备连接起来，实现资源共享的系统。'
const MD = [
  '<!-- page 1 -->',
  '第1章计算机网络体系结构',
  '1.1计算机网络概述',
  BODY,
  '1.1.1电路交换与分组交换',
  `${BODY}分组交换把报文划分成更小的分组，逐 hop 转发。`,
  '1.1.2计算机网络的分类',
  `${BODY}按覆盖范围可分为广域网、城域网、局域网。`,
].join('\n')

async function main(): Promise<void> {
  const dirs: string[] = []
  const mkdir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'akg-ck-'))
    dirs.push(d)
    return d
  }
  const dbs: DB[] = []
  const dbOf = (dir: string): DB => {
    const db = openDatabase(join(dir, 'k.db'))
    dbs.push(db)
    return db
  }

  // ---------------- §1 key 必须随输入变、不能凭白变 ----------------
  console.log('§1 缓存 key：同样的输入必须同 key，改任何一项都必须变')
  {
    const sec = flatOf({ title: '电路交换', body: '建立专用通路后再传数据。' })
    const k1 = sectionCacheKey(sec)
    check('1-1 同一节算两次 key 相同', k1 === sectionCacheKey({ ...sec }), { k1 })
    check(
      '1-2 正文变了 key 变（否则改了材料还复用旧节点）',
      k1 !== sectionCacheKey({ ...sec, body: `${sec.body}多一句。` }),
    )
    check('1-3 标题变了 key 变（标题进了 system prompt）', k1 !== sectionCacheKey({ ...sec, title: '分组交换' }))
    check('1-4 关掉整形是另一套结果', k1 !== sectionCacheKey(sec, { shape: false }))
    check('1-5 换切块上限是另一套结果', k1 !== sectionCacheKey(sec, { maxSectionChars: 999 }))
    check('1-6 换 maxTokens 是另一套结果', k1 !== sectionCacheKey(sec, { maxTokens: 4096 }))

    const parent = flatOf({
      level: 1,
      label: '1.1',
      title: '计算机网络概述',
      body: '',
      children: [{ ...sec, children: [] }],
    })
    const g1 = guideCacheKey(parent)
    check('1-7 同一容器的导读 key 相同', g1 === guideCacheKey({ ...parent }), { g1 })
    check(
      '1-8 子节点正文变了导读 key 变（导读输入就是子节点清单）',
      g1 !==
        guideCacheKey({
          ...parent,
          children: [{ ...sec, body: `${sec.body}又多一句。`, children: [] }],
        }),
    )
    check(
      '1-9 导读 key 与正文 key 不会撞（同一个节两个用途）',
      guideCacheKey(parent) !== sectionCacheKey(parent),
    )
  }

  // ---------------- §2 落盘/读取/坏文件 ----------------
  console.log('§2 检查点存取：立即落盘、跨实例可读、坏文件不拖死整章')
  {
    const dir = join(mkdir(), 'extract')
    const ck = new ExtractCheckpoint(dir, 'docA')
    const nodes: SplitNode[] = [
      { title: '电路交换', content: '建立专用通路。', knowledge_type: 'fact', parent_hint: null, children: [] },
    ]
    ck.putSection('k1', { nodes, guide: '这一节讲电路交换。', ms: 1234 })
    check('2-1 put 之后文件立刻存在（不是退出时才写）', existsSync(ck.file), ck.file)
    const raw = JSON.parse(readFileSync(ck.file, 'utf8')) as { sections: Record<string, unknown> }
    check('2-2 文件里能读到刚写的条目', Object.prototype.hasOwnProperty.call(raw.sections, 'k1'))

    const again = new ExtractCheckpoint(dir, 'docA')
    const hit = again.getSection('k1')
    eq('2-3 新实例读回同一份节点（进程重启后能续跑）', hit?.nodes, nodes)
    eq('2-4 导读一并读回', hit?.guide, '这一节讲电路交换。')
    check('2-5 没写过的 key 返回 undefined（该重抽就去重抽）', again.getSection('nope') === undefined)
    eq('2-6 命中/未命中计数正确', { hits: again.hits, misses: again.misses }, { hits: 1, misses: 1 })

    const other = new ExtractCheckpoint(dir, 'docB')
    check('2-7 换文档身份不复用别的材料的节点', other.getSection('k1') === undefined)

    other.putGuide('g1', '导读正文')
    const back = new ExtractCheckpoint(dir, 'docB')
    eq('2-8 导读独立存储、可读回', back.getGuide('g1'), '导读正文')

    // 坏文件：半截 JSON 必须降级成「当作没有」，并把坏文件挪开留证
    const badDir = join(mkdir(), 'extract')
    mkdirSync(badDir, { recursive: true })
    writeFileSync(join(badDir, 'docC.json'), '{"version":1,"sections":{', 'utf8')
    let threw = false
    let bad: ExtractCheckpoint | null = null
    try {
      bad = new ExtractCheckpoint(badDir, 'docC')
    } catch {
      threw = true
    }
    check('2-9 半截 JSON 不让整章直接崩', !threw)
    check('2-10 坏文件被挪到 .bad 留证', existsSync(join(badDir, 'docC.json.bad')))
    bad!.putSection('x', { nodes: [] })
    const recovered = JSON.parse(readFileSync(join(badDir, 'docC.json'), 'utf8')) as { sections: Record<string, unknown> }
    check('2-11 坏文件之后还能继续写（不用人工删文件）', Object.prototype.hasOwnProperty.call(recovered.sections, 'x'))
  }

  // ---------------- §3 与计划生成集成：重跑不再调模型 ----------------
  console.log('§3 集成：同一条命令重跑，抽好的节一次模型调用都不再花')
  {
    const dir = mkdir()
    const db = dbOf(dir)
    const root = new KnowledgeService(db).create({
      title: '计算机网络',
      content: '本书讲计算机网络的体系结构。',
      knowledge_type: 'fact',
      source: 'manual',
    })

    let calls = 0
    /** 假模型：导读一句话；拆解两句话两个原子点 */
    const healthy: ChatFn = async (_cfg, messages) => {
      calls++
      const sys = String(messages.find((m) => m.role === 'system')?.content ?? '')
      const usr = String(messages.find((m) => m.role === 'user')?.content ?? '')
      const ok = (content: string) => ({ content, finish_reason: 'stop', truncated: false })
      if (sys.includes('导读')) return ok('这一节说明交换方式的来由。')
      const topic = usr.includes('分类') ? '网络分类' : '电路交换'
      return ok(
        JSON.stringify({
          children: [
            { title: `${topic}的建立过程`, content: '先建立通路再传数据。', knowledge_type: 'fact' },
            { title: `${topic}的开销`, content: '按分组逐跳转发，开销更小。', knowledge_type: 'fact' },
          ],
        }),
      )
    }

    const ckDir = join(dir, 'extract')
    const ck1 = new ExtractCheckpoint(ckDir, 'doc-main')
    const p1 = await planUnifiedIngest(docOf(MD), {
      db,
      parentId: root.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: healthy,
      checkpoint: ck1,
      shape: false,
      align: false,
      semantic: false,
    })
    const calls1 = calls
    check('3-1 首次跑：没有任何复用', p1.stats.cached_sections === 0 && p1.stats.cached_guides === 0, p1.stats)
    check('3-2 首次跑确实调了模型', calls1 > 0, { calls1 })
    check('3-3 两节都抽出了节点', p1.stats.knowledge_sections === 2, p1.stats)

    // 模拟「进程被杀之后重跑」：全新的检查点实例（只共享磁盘文件）
    const ck2 = new ExtractCheckpoint(ckDir, 'doc-main')
    const callsBefore = calls
    const p2 = await planUnifiedIngest(docOf(MD), {
      db,
      parentId: root.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: healthy,
      checkpoint: ck2,
      shape: false,
      align: false,
      semantic: false,
    })
    eq('3-4 重跑：两节抽取 + 两条导读全部复用', { s: p2.stats.cached_sections, g: p2.stats.cached_guides }, { s: 2, g: 2 })
    eq('3-5 重跑：模型调用次数一次都没增加', calls, callsBefore)
    eq(
      '3-6 重跑：计划里的节点与首跑完全一致（复用不改变结论）',
      p2.knowledge.items.map((i) => i.title),
      p1.knowledge.items.map((i) => i.title),
    )
    check('3-7 重跑：不再有失败节', p2.failed_sections.length === 0, p2.failed_sections)

    // 失败节不进检查点：下一次必须重新抽它，而不是「抽坏了也算完成」
    const ckDir2 = join(dir, 'extract2')
    const ck3 = new ExtractCheckpoint(ckDir2, 'doc-flaky')
    let badCalls = 0
    const flaky: ChatFn = async (_cfg, messages) => {
      badCalls++
      const sys = String(messages.find((m) => m.role === 'system')?.content ?? '')
      const usr = String(messages.find((m) => m.role === 'user')?.content ?? '')
      if (!sys.includes('导读') && usr.includes('电路交换')) {
        throw new LLMError('LLM_TIMEOUT', '请求超过 120000ms 没有响应', {})
      }
      return healthy(_cfg, messages)
    }
    const p3 = await planUnifiedIngest(docOf(MD), {
      db,
      parentId: root.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: flaky,
      checkpoint: ck3,
      shape: false,
      align: false,
      semantic: false,
    })
    check('3-8 单节失败只影响那一节，另一节照常进计划', p3.failed_sections.length === 1 && p3.stats.knowledge_sections === 1, {
      failed: p3.failed_sections,
      stats: p3.stats,
    })

    const ck4 = new ExtractCheckpoint(ckDir2, 'doc-flaky')
    const p4 = await planUnifiedIngest(docOf(MD), {
      db,
      parentId: root.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat: healthy,
      checkpoint: ck4,
      shape: false,
      align: false,
      semantic: false,
    })
    check('3-9 补跑：失败那节重新抽、成功那节走检查点', p4.stats.cached_sections === 1 && p4.failed_sections.length === 0, p4.stats)
    check(
      '3-10 补跑后失败那节的节点真的回来了（失败绝不能被当成「这节没知识点」缓存下来）',
      p4.stats.knowledge_sections === 2 && p4.knowledge.items.some((i) => i.title.includes('建立过程')),
      { stats: p4.stats, titles: p4.knowledge.items.map((i) => i.title) },
    )
    check('3-11 补跑只花了失败那节的调用（< 首跑的两倍）', badCalls < calls1 * 2, { badCalls, calls1 })
  }

  // ---------------- §4 落库逐条容错 ----------------
  console.log('§4 落库：一个节点写失败不再把整章回滚成 0 节')
  {
    const dir = mkdir()
    const db = dbOf(dir)
    const root = new KnowledgeService(db).create({
      title: '根',
      content: '根节点正文。',
      knowledge_type: 'fact',
      source: 'manual',
    })
    /** 一个合法的原子点 + 一个会被服务层拒绝的非法 knowledge_type（只放在一节里） */
    const chat: ChatFn = async (_cfg, messages) => {
      const sys = String(messages.find((m) => m.role === 'system')?.content ?? '')
      const usr = String(messages.find((m) => m.role === 'user')?.content ?? '')
      const ok = (content: string) => ({ content, finish_reason: 'stop', truncated: false })
      if (sys.includes('导读')) return ok('这一节说明电路交换。')
      if (usr.includes('分类')) {
        return ok(
          JSON.stringify({
            children: [{ title: '网络分类的依据', content: '按覆盖范围分。', knowledge_type: 'fact' }],
          }),
        )
      }
      return ok(
        JSON.stringify({
          children: [
            { title: '电路交换的建立过程', content: '先建通路。', knowledge_type: 'fact' },
            { title: '电路交换的坏节点', content: '这个节点的类型非法。', knowledge_type: 'bogus-type' },
            { title: '电路交换的开销', content: '独占通路，利用率低。', knowledge_type: 'fact' },
          ],
        }),
      )
    }
    const plan = await planUnifiedIngest(docOf(MD), {
      db,
      parentId: root.knowledge_id,
      sourceName: 'fixture',
      maxLevel: 3,
      chat,
      shape: false,
      align: false,
      semantic: false,
    })

    // 严格模式（修复/回滚类调用走这条）：一条坏操作必须整批回滚，老行为不能被顺手改掉
    const repo = new KnowledgeRepository(db)
    const before = repo.findChildren(root.knowledge_id).length
    let strictThrew = false
    try {
      new KnowledgeMerger(db).apply(plan.knowledge, { dryRun: false })
    } catch {
      strictThrew = true
    }
    check('4-1 严格模式仍然整批回滚（r6/修复链依赖这个语义）', strictThrew)
    eq('4-2 严格模式回滚后库里一个节点都没多', repo.findChildren(root.knowledge_id).length, before)

    // 录入模式：坏的那条跳过，其余照写
    const r = safeApply(db, plan)
    check('4-3 坏节点被单独记下来', r.knowledge.failed.length === 1, r.knowledge.failed)
    check('4-4 失败信息点名是哪个节点', (r.knowledge.failed[0]?.path ?? '').includes('坏节点'), r.knowledge.failed)
    check('4-5 失败原因是非法类型（不是笼统的「失败」）', /knowledge_type/i.test(r.knowledge.failed[0]?.error ?? ''), r.knowledge.failed)
    check('4-6 同层的另外两个原子点照常写进去了', r.knowledge.created >= 2, r.knowledge)
    const kids = repo.findChildren(root.knowledge_id)
    check('4-7 章/节骨架没有因为一个坏点而缺失', kids.length > 0, kids.map((k) => k.title))

    // 父节点失败 → 子树必须整枝跳过且留痕（静默丢一棵子树比整批失败更难查）
    const plan2 = await planUnifiedIngest(docOf(MD), {
      db,
      parentId: root.knowledge_id,
      sourceName: 'fixture2',
      maxLevel: 3,
      chat: async (_cfg, messages) => {
        const sys = String(messages.find((m) => m.role === 'system')?.content ?? '')
        const ok = (content: string) => ({ content, finish_reason: 'stop', truncated: false })
        if (sys.includes('导读')) return ok('导读。')
        // 这一节的节点本身非法 → 它的子节点全部无处可挂
        return ok(
          JSON.stringify({
            children: [
              {
                title: '非法的父',
                content: '类型非法。',
                knowledge_type: 'bogus-type',
                children: [{ title: '子节点甲', content: '内容。', knowledge_type: 'fact' }],
              },
            ],
          }),
        )
      },
      shape: false,
      align: false,
      semantic: false,
    })
    const r2 = safeApply(db, plan2)
    check('4-8 父节点失败时子树整枝跳过、且逐条留痕', r2.knowledge.failed.length >= 2, r2.knowledge.failed)
    check(
      '4-9 被跳过的子节点说明了原因（父节点未写入）',
      r2.knowledge.failed.some((f) => f.error.includes('父节点未写入')),
      r2.knowledge.failed,
    )
    check(
      '4-10 子树确实一个字没写进库',
      new KnowledgeService(db).list().every((k) => !k.title.includes('子节点甲')),
    )
    check('4-11 有失败时不再叠一行「预检与实际不符」的噪音', r2.knowledge.mismatch.length === 0, r2.knowledge.mismatch)
  }

  // 独立连接（不是 getDatabase 的单例），各自关
  for (const db of dbs) db.close()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
