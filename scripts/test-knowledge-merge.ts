// 知识点链路（material）纯逻辑测试：章节切分 → 节点树拼装 → 比对 → 落库。
//
// 不调 LLM：抽取结果用 fixture 的 SplitNode[] 直接注入。
// 三处最容易被写坏的地方各有一组断言：
//   ① 目录/页眉必须被剔掉，否则按目录重新建一遍树（章序会烂成 3,4,5,6,1,2）；
//   ② 内容比对必须「只有新内容包含旧内容」才覆盖，手写笔记不能被 LLM 重写稿冲掉；
//   ③ dry-run 与真实执行必须走同一份 plan（预检说 3 条就必须 3 条，不一致要报 mismatch）。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, closeDatabase, type DB } from '../packages/core/src/db/connection.js'
import { buildOutline, flattenOutline, titleKey, selectChapters } from '../packages/core/src/ingest/outline.js'
import { relateContent, KnowledgeMerger, buildKnowledgeTree, type MergePlan } from '../packages/core/src/ingest/knowledge-merge.js'
import { KnowledgeService } from '../packages/core/src/services/knowledge-service.js'
import { splitLongText, sectionSystemPrompt, extractSectionGuide } from '../packages/core/src/ingest/extract-knowledge.js'
import { LLMError } from '../packages/core/src/llm/client.js'
import type { ParsedDocument } from '../packages/core/src/ingest/parse.js'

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

/** 一页正文（≥25 字/行，让 findBodyStart 认得出这是正文） */
const BODY = '计算机网络是把分布在不同地点、具有独立功能的多台计算机通过通信设备连接起来，实现资源共享的系统。'

async function main(): Promise<void> {
  // ---------------- §1 章节切分 ----------------
  console.log('§1 章节切分：目录/页眉/页码噪声都要剔干净')
  const MD = [
    '<!-- page 1 -->',
    '第1章计计算机网络体系结构·',
    '1.1计算机网络概述',
    '1.1.1计算机网络的概念..3',
    '1.1.2计算机网络的组成·5',
    '1.2计算机网络体系结构..8',
    '<!-- page 2 -->',
    '第 1章计算机网络体系结构',
    '1.1计算机网络概述',
    `${BODY}${BODY}`,
    '1.1.1计算机网络的概念',
    `${BODY}`,
    '1.1.2计算机网络的组成',
    `${BODY}${BODY}`,
    '1.1.3本节习题精选',
    '01.计算机网络可被理解为（）',
    'A.软件模块B.互连的自治计算机集合',
    '1.1.4答案与解析',
    '01.B',
    '<!-- page 3 -->',
    '第 1章 讠计算机网络体系结构',
    '1.2计算机网络体系结构',
    `${BODY}`,
    '1.2.1计算机网络分层结构',
    `${BODY}${BODY}`,
    // 正文页眉里粘着页码：标题必须被剥干净，否则图里会出现「本章小结及疑难点.28」这种节点
    '1.3本章小结及疑难点.28',
    `${BODY}`,
  ].join('\n')

  const tree = buildOutline(docOf(MD))
  eq('1-1 只有 1 章（目录里的条目没被当正文）', tree.length, 1)
  eq('1-2 章名去掉了 OCR 噪声与页码', tree[0]?.title, '计算机网络体系结构')
  const secs = flattenOutline(tree)
  const labels = secs.map((s) => s.label)
  check('1-3 1.1 / 1.1.1 / 1.1.2 都在', ['1.1', '1.1.1', '1.1.2'].every((l) => labels.includes(l)), labels)
  check('1-4 目录里的 1.2 没被当成正文（章内 1.2 只出现一次）', labels.filter((l) => l === '1.2').length === 1, labels)
  const q = secs.find((s) => s.label === '1.1.3')
  const a = secs.find((s) => s.label === '1.1.4')
  eq('1-5 习题段 kind=exercise', q?.kind, 'exercise')
  eq('1-6 答案段 kind=answer', a?.kind, 'answer')
  const c111 = secs.find((s) => s.label === '1.1.1')
  check('1-7 1.1.1 的正文只含自己那段（没吞下 1.1.2）', (c111?.body ?? '').includes('计算机网络是') && !(c111?.body ?? '').includes('1.1.2'), c111?.body?.slice(0, 40))
  eq('1-8 path 用标题而不是编号', c111?.path, '计算机网络体系结构 / 计算机网络概述 / 计算机网络的概念')
  eq('1-9 path_key 剥掉了编号与标点', c111?.path_key, '计算机网络体系结构/计算机网络概述/计算机网络的概念')
  // 变异：stripPageNo 变恒等 → 标题尾巴带 `.28` → 红
  eq('1-12 节标题上粘的页码被剥掉', secs.find((s) => s.label === '1.3')?.title, '本章小结及疑难点')

  // 标题被 OCR 压成一个缩写 / 一个汉字，但编号下有子节 → 仍必须建节（否则整节内容静默消失）
  //   真实数据：`5.2UDP-`、`5.3TCP`、`3.2组-`；`5.5 GHz` 是小数，不能当标题。
  const acr = [
    '<!-- page 1 -->',
    '第 5章传输层',
    '5.1传输层提供的服务',
    `${BODY}`,
    '5.2UDP-',
    `${BODY}`,
    '5.2.1UDP数据报',
    `${BODY}`,
    '5.3 TCP',
    `${BODY}`,
    '5.3.1TCP的特点',
    `${BODY}`,
    '5.4组-',
    `${BODY}`,
    '5.4.1字符计数法',
    `${BODY}`,
    '5.5 GHz',
    `${BODY}`,
  ].join('\n')
  const acrSecs = flattenOutline(buildOutline(docOf(acr)))
  const acrLabels = acrSecs.map((s) => s.label)
  check('1-13 纯缩写标题（5.2UDP / 5.3 TCP）按「有子节」认出来', acrLabels.includes('5.2') && acrLabels.includes('5.3'), acrLabels)
  eq('1-14 缩写标题去掉 OCR 尾巴', acrSecs.find((s) => s.label === '5.2')?.title, 'UDP')
  // 变异：`asSection` 忽略 knownParents（回到 cjkCount<2 就丢）→ 1-13 / 1-15 红
  check('1-15 标题被打烂成一个汉字也认（5.4组-）', acrLabels.includes('5.4'), acrLabels)
  // 变异：knownParents 判据写成「有子节就无脑收」→ 小数行被当标题 → 红
  check('1-16 `5.5 GHz` 这种小数不当标题', !acrLabels.includes('5.5'), acrLabels)

  // 页眉重复的章标题不能变成多个章
  const hdr = ['<!-- page 1 -->', '第 2章物理层', BODY, '2.1通信基础', BODY, '<!-- page 2 -->', '第 2章物理层', BODY].join('\n')
  const t2 = buildOutline(docOf(hdr))
  eq('1-10 页眉重印的章标题只算一章', t2.length, 1)
  eq('1-11 章名取众数、不带页码', t2[0]?.title, '物理层')

  // --chapter 选择器：`第3章` 必须**只**选出第 3 章。
  // 曾经的写法把 `第3章` replace 成空串再 startsWith('') → 恒真 → 抽了全书（白跑 88s 才发现）。
  const twoCh = buildOutline(
    docOf([
      '<!-- page 1 -->',
      '第 1章计算机网络体系结构',
      '1.1计算机网络概述',
      BODY,
      '<!-- page 2 -->',
      '第 3章数据链路层',
      '3.1数据链路层的功能',
      BODY,
    ].join('\n')),
  )
  eq('1-17 `第3章` 只选出第3章', selectChapters(twoCh, '第3章').map((c) => c.label), ['第3章'])
  eq('1-18 `第3章 数据链路层` 也认', selectChapters(twoCh, '第3章 数据链路层').length, 1)
  eq('1-19 只给标题（数据链路层）也认', selectChapters(twoCh, '数据链路层').map((c) => c.label), ['第3章'])
  // 变异：选择器恒返回全部 → 1-17 红；恒返回空 → 1-19 红
  eq('1-20 没匹配到就是空（不能退化成全书）', selectChapters(twoCh, '第9章').length, 0)

  // ---------------- §2 内容比对四态 ----------------
  console.log('§2 内容比对：只有「新包含旧」才允许覆盖')
  eq('2-1 完全相同 → same', relateContent('abc', 'abc'), 'same')
  eq('2-2 空白差异不算变化', relateContent('a b', 'a  b\n'), 'same')
  eq('2-3 新内容更全 → new_wider', relateContent('定义', '定义\n\n还讲了组成'), 'new_wider')
  eq('2-4 库里更全 → old_wider', relateContent('定义\n\n还讲了组成', '定义'), 'old_wider')
  eq('2-5 各有独有内容 → differ', relateContent('甲说 A', '乙说 B'), 'differ')
  eq('2-6 库里为空 → old_empty', relateContent('', '新内容'), 'old_empty')

  // ---------------- §3 splitLongText ----------------
  console.log('§3 超长正文按空行切块（不切句子）')
  const long = ['段一'.repeat(20), '段二'.repeat(20), '段三'.repeat(20)].join('\n\n')
  const parts = splitLongText(long, 100)
  check('3-1 切成多块', parts.length > 1, parts.length)
  check('3-2 每块都没超太多（≤1.5 倍上限）', parts.every((p) => p.length <= 150), parts.map((p) => p.length))
  // 分块之间丢掉的是分隔空行，不该丢任何字
  eq('3-3 拼回去一个字都没丢', parts.join('').replace(/\s/g, ''), long.replace(/\s/g, ''))
  eq('3-4 不超限时原样返回', splitLongText('短文本', 100), ['短文本'])

  // ---------------- §4 比对计划 ----------------
  console.log('§4 比对计划：create / unchanged / update / conflict / missing')
  const dir = mkdtempSync(join(tmpdir(), 'akg-merge-'))
  const dbPath = join(dir, 'k.db')
  const db: DB = openDatabase(dbPath)
  try {
    const svc = new KnowledgeService(db)
    const root = svc.create({ title: '计算机网络', content: '根节点' })
    // 库里的四个子节点：同名同内容、同名但库里更全、同名但各有独有、库里独有
    svc.create({ title: '计算机网络的概念', content: '旧的定义', parent_id: root.knowledge_id })
    svc.create({ title: '计算机网络的组成', content: '旧组成很长很长的一段说明', parent_id: root.knowledge_id })
    svc.create({ title: '计算机网络的分类', content: '甲说 A', parent_id: root.knowledge_id })
    svc.create({ title: '手工独有的节点', content: '这段是手写的，不许删', parent_id: root.knowledge_id })

    const merger = new KnowledgeMerger(db)
    const nodes = [
      { title: '计算机网络的概念', content: '旧的定义' }, // unchanged
      { title: '计算机网络的组成', content: '旧组成很长很长的一段说明，又补了硬件部分' }, // update（新包含旧）
      { title: '计算机网络的分类', content: '乙说 B' }, // conflict
      { title: '计算机网络的功能', content: '新节点' }, // create
    ]
    const plan = merger.plan(root.knowledge_id, nodes)
    const byTitle = new Map(plan.items.map((i) => [i.title, i]))
    eq('4-1 同名同内容 → unchanged', byTitle.get('计算机网络的概念')?.action, 'unchanged')
    eq('4-2 新包含旧 → update', byTitle.get('计算机网络的组成')?.action, 'update')
    eq('4-3 各有独有 → conflict', byTitle.get('计算机网络的分类')?.action, 'conflict')
    eq('4-4 库里没有 → create', byTitle.get('计算机网络的功能')?.action, 'create')
    eq('4-5 库里独有 → missing', byTitle.get('手工独有的节点')?.action, 'missing')
    eq('4-6 计数正确', plan.counts, { create: 1, unchanged: 1, update: 1, conflict: 1, missing: 1 })
    check('4-7 只有 create/update 进 ops', plan.ops.length === 2, plan.ops.map((o) => o.action))
    eq('4-8 path 带父节点标题', byTitle.get('计算机网络的概念')?.path, '计算机网络 / 计算机网络的概念')

    // reportMissing=false 时不出 missing（分批试跑用）
    const partial = merger.plan(root.knowledge_id, nodes, { reportMissing: false })
    eq('4-9 关闭 missing 报告后不再列出', partial.counts.missing, 0)

    // ---------------- §5 dry-run 与执行同源 ----------------
    console.log('§5 dry-run 不写；真写的条数与预检一致')
    const before = svc.list().length
    const dry = merger.apply(plan, { dryRun: true })
    eq('5-1 dry-run 什么都不改', svc.list().length, before)
    eq('5-2 dry-run 返回 0', [dry.created, dry.updated], [0, 0])

    const real = merger.apply(plan, { dryRun: false })
    eq('5-3 created 与预检一致', real.created, plan.counts.create)
    eq('5-4 updated 与预检一致', real.updated, plan.counts.update)
    eq('5-5 没有 mismatch', real.mismatch, [])
    const after = svc.list().length
    eq('5-6 只多了一个节点', after, before + 1)
    const upd = svc.list().find((k) => k.title === '计算机网络的组成')
    check('5-7 update 真的写进去了', (upd?.content ?? '').includes('又补了硬件部分'), upd?.content)
    const keep = svc.list().find((k) => k.title === '手工独有的节点')
    check('5-8 missing 的节点没被删', keep !== undefined && keep.content.includes('不许删'), keep?.content)
    const conflict = svc.list().find((k) => k.title === '计算机网络的分类')
    eq('5-9 conflict 保持原文不动', conflict?.content, '甲说 A')

    // ---------------- §6 二次执行幂等 ----------------
    console.log('§6 同一份输入再跑一次：不该再建/再改')
    const plan2 = merger.plan(root.knowledge_id, nodes)
    eq('6-1 第二次没有任何 create', plan2.counts.create, 0)
    eq('6-2 第二次 update 也应为 0（正文已一致）', plan2.counts.update, 0)
    check('6-3 冲突仍然存在（没被悄悄改掉）', plan2.counts.conflict === 1, plan2.counts)

    // ---------------- §7 节点树拼装 ----------------
    console.log('§7 章节树 + 原子点 拼装')
    const t = buildOutline(
      docOf(['<!-- page 1 -->', '第1章计算机网络体系结构', '1.1计算机网络概述', BODY, '1.1.1计算机网络的概念', BODY, '1.1.2本节习题精选', '01.题'].join('\n')),
    )
    const kt = buildKnowledgeTree(t, new Map([['计算机网络体系结构 / 计算机网络概述 / 计算机网络的概念', { nodes: [{ title: '定义', content: '计算机网络是…', knowledge_type: 'fact', parent_hint: null }] }]]))
    eq('7-1 顶层只有一章', kt.length, 1)
    const ch = kt[0]
    eq('7-2 章 → 节 → 小节 → (原子点)', ch?.children?.[0]?.children?.[0]?.children?.map((c) => c.title), ['定义'])
    // 全量模式（prune: false）：剪枝关掉时也必须跳过习题/答案节，
    // 否则习题正文会被当成「讲解」进知识树。剪枝开着时这条会被 prune 掩盖（恒真），所以单独测。
    const full = buildKnowledgeTree(t, new Map(), { prune: false })
    eq(
      '7-3 全量模式下习题节被跳过',
      (full[0]?.children?.[0]?.children ?? []).map((c) => c.title),
      ['计算机网络的概念'],
    )
    check('7-4 容器没正文时给导读（不留空壳）', (kt[0]?.content ?? '').length > 0, kt[0]?.content)

    // 容器正文必须是**模型写的导读**，不能回退到 `sec.body` 原文。
    //   真实数据：`数据链路层所处的地位` 689 字原文里 5 处 `顿`（帧）、两处页眉
    //   `522027年计算机网络考研复习指导`、三张图的 ASCII 残骸——直接铺进图谱，
    //   用户点开第一个节点就以为整条链路没走 AI。
    const dirty = '顿长等于帧的数据部分长度加上首部和尾部的长度。522027年计算机网络考研复习指导'
    const t7 = buildOutline(
      docOf(['<!-- page 1 -->', '第1章计算机网络体系结构', '1.1计算机网络概述', dirty, '1.1.1计算机网络的概念', dirty].join('\n')),
    )
    const path7 = '计算机网络体系结构 / 计算机网络概述 / 计算机网络的概念'
    // 剪枝关掉：本次只验「正文取自哪里」，不想让 prune 把没抽到原子点的节点先删掉
    const withGuide = buildKnowledgeTree(t7, new Map([[path7, { nodes: [], guide: '本节说明计算机网络的定义与组成。' }]]), { prune: false })
    eq('7-5 容器正文用导读', withGuide[0]?.children?.[0]?.children?.[0]?.content, '本节说明计算机网络的定义与组成。')
    const noGuide = buildKnowledgeTree(t7, new Map([[path7, { nodes: [] }]]), { prune: false })
    const noGuideBody = noGuide[0]?.children?.[0]?.children?.[0]?.content ?? ''
    // 导读缺失 → 退化成本节清单；**绝不能退化成原文**（否则 OCR 噪声又回来了，且字数更多，
    // 落库后比对恒判 old_wider，再也覆盖不掉）
    check(
      '7-6 导读缺失时退化为子节点清单，且不含 OCR 噪声',
      noGuideBody.length > 0 && !noGuideBody.includes('顿') && !noGuideBody.includes('522027'),
      noGuideBody,
    )
    check('7-7 导读优先于原文（原文再长也不用）', !(withGuide[0]?.children?.[0]?.children?.[0]?.content ?? '').includes('522027'), withGuide[0]?.children?.[0]?.children?.[0]?.content)

    // 原子点的 prompt：必须要求「用自己的话」，不能是「content 以原文为主」。
    //   后者是 R35 第一次落库时的写法，结果 8 个原子点全是「顺过的原文」，
    //   用户的原话是「怎么像是 ocr 原始输出」。
    const sec7 = flattenOutline(t7).find((s) => s.label === '1.1.1')
    const prompt7 = sectionSystemPrompt(sec7!)
    check(
      '7-8 原子点 prompt 要求重述（不再「以原文为主」）',
      !prompt7.includes('以原文为主') && prompt7.includes('不要照抄原文句子'),
      prompt7.slice(0, 100),
    )
    // 导读不静默返回空串：空正文要显式抛错（否则容器正文变成空壳，肉眼看不出来）
    let guideErr = ''
    try {
      await extractSectionGuide({ ...sec7!, body: '   ' })
    } catch (e) {
      guideErr = (e as LLMError).code ?? ''
    }
    eq('7-9 空正文生成导读 → GUIDE_NO_INPUT', guideErr, 'GUIDE_NO_INPUT')

    // ---------------- §8 占位父键解析不到 → 抛错并回滚 ----------------
    // 真实事故：手工裁剪计划时把父节点的 create op 删了，子节点的 parent_id 还指着
    //   `__new__…` 占位键 → 旧实现 `?? null` 静默把子树挂成根节点，7 个 OSI 层节点飞到根级。
    //   这是「计划与 ops 不一致」的编程错误，必须整事务回滚，不能留半棵树。
    console.log('§8 计划与 ops 不一致时整体回滚')
    const mkItem = (path: string, title: string, parentId: string) => ({
      action: 'create' as const,
      path,
      title,
      parent_id: parentId,
      reason: '',
      new_chars: 4,
      old_chars: 0,
    })
    const orphanPlan: MergePlan = {
      parent_id: root.knowledge_id,
      counts: { create: 2, unchanged: 0, update: 0, conflict: 0, missing: 0 },
      items: [],
      missing_total: 0,
      cross_level: 0,
      ops: [
        {
          action: 'create',
          item: mkItem('计算机网络 / 正常节点', '正常节点', root.knowledge_id),
          node: { title: '正常节点', content: '正常内容' },
        },
        {
          // 父键指向的路径在 ops 里**没有**对应的 create（被裁掉了）
          action: 'create',
          item: mkItem('计算机网络 / 被删掉的父节点 / 孤儿节点', '孤儿节点', '__new__计算机网络 / 被删掉的父节点'),
          node: { title: '孤儿节点', content: '孤儿内容' },
        },
      ],
    }
    const before8 = svc.list().length
    let orphanErr = ''
    try {
      merger.apply(orphanPlan, { dryRun: false })
    } catch (e) {
      orphanErr = (e as Error).message
    }
    // 变异：`throw` 改回 `realParent = null` → 8-1 / 8-3 红
    check('8-1 父键解析不到 → 抛错（不回落成根节点）', orphanErr.includes('占位键'), orphanErr)
    eq('8-2 抛错后整事务回滚（前一条 create 也没留下）', svc.list().length, before8)
    check('8-3 孤儿节点确实没进库', !svc.list().some((k) => k.title === '孤儿节点'))
    eq(
      '8-4 根节点仍只有原来那一个（没多出飞上来的子树）',
      svc.list().filter((k) => k.parent_id === null).map((k) => k.title),
      ['计算机网络'],
    )
    // ---------------- §9 容器导读随子节点刷新 ----------------
    // 真实事故（第二章补跑）：`物理层` / `传输介质` 这类容器节点的正文是**子节点摘要**
    // （LLM 导读），每次重跑都不一样 → 恒判 conflict 或 old_wider，
    // 于是容器永远卡在第一次那份导读上，子节点换了它还在描述旧结构。
    // 判据：两边都是容器 + 库里这份没被人工编辑过（edit_count=0）→ 允许覆盖。
    console.log('§9 容器导读：未人工编辑过的可覆盖，叶子与手工改过的仍严格')
    const root9 = svc.create({ title: '物理层', content: '章导读（旧）' })
    const sec9 = svc.create({ title: '传输介质', content: '旧导读讲双绞线与同轴电缆', parent_id: root9.knowledge_id })
    svc.create({ title: '双绞线', content: '双绞线正文', parent_id: sec9.knowledge_id })
    const leaf9 = svc.create({ title: '同轴电缆', content: '同轴电缆旧正文', parent_id: sec9.knowledge_id })
    // 手工改过的容器：edit_count > 0
    const hand9 = svc.create({ title: '物理层设备', content: '手工整理的导读', parent_id: root9.knowledge_id })
    svc.create({ title: '中继器', content: '中继器正文', parent_id: hand9.knowledge_id })
    svc.update(hand9.knowledge_id, { content: '手工整理过一遍的导读' })

    const nodes9 = [
      {
        title: '传输介质',
        content: '新导读（换了一批子节点后的说法）',
        children: [
          { title: '双绞线', content: '双绞线正文' },
          { title: '同轴电缆', content: '同轴电缆新正文' },
        ],
      },
      { title: '物理层设备', content: '又一份机器导读', children: [{ title: '中继器', content: '中继器正文' }] },
    ]
    const plan9 = merger.plan(root9.knowledge_id, nodes9)
    const by9 = new Map(plan9.items.map((i) => [i.title, i]))
    eq('9-1 容器 differ → update（不再卡在 conflict）', by9.get('传输介质')?.action, 'update')
    check('9-2 update 的理由写清是导读刷新', (by9.get('传输介质')?.reason ?? '').includes('导读'), by9.get('传输介质')?.reason)
    eq('9-3 手工编辑过的容器 → conflict（不能冲掉人写的）', by9.get('物理层设备')?.action, 'conflict')
    eq('9-4 叶子仍然严格：各有独有 → conflict', by9.get('同轴电缆')?.action, 'conflict')

    // 旧正文更全（old_wider）：容器也要能覆盖——第一章就是这么卡住的
    const wide9 = svc.create({ title: '信道', content: '旧导读很长很长，包含了这次新导读的全部内容还多一段', parent_id: root9.knowledge_id })
    svc.create({ title: '香农', content: '香农正文', parent_id: wide9.knowledge_id })
    const planWide = merger.plan(root9.knowledge_id, [
      { title: '信道', content: '旧导读很长很长，包含了这次新导读的全部内容', children: [{ title: '香农', content: '香农正文' }] },
    ])
    eq('9-5 容器 old_wider → update（不是 unchanged）', planWide.items.find((i) => i.title === '信道')?.action, 'update')

    // 关掉开关后回到保守行为
    const planOff = merger.plan(root9.knowledge_id, nodes9, { containerRefresh: false })
    eq('9-6 关掉刷新 → 容器回到 conflict', planOff.items.find((i) => i.title === '传输介质')?.action, 'conflict')
    const planOffWide = merger.plan(
      root9.knowledge_id,
      [{ title: '信道', content: '旧导读很长很长，包含了这次新导读的全部内容', children: [{ title: '香农', content: '香农正文' }] }],
      { containerRefresh: false },
    )
    eq('9-7 关掉刷新 → old_wider 回到 unchanged', planOffWide.items.find((i) => i.title === '信道')?.action, 'unchanged')

    // 叶子节点不带 children 时，即使 edit_count=0 也不能覆盖
    const leafKeep = merger.plan(sec9.knowledge_id, [{ title: '同轴电缆', content: '完全不同的说法' }])
    eq('9-8 叶子（无 children）不享受容器规则', leafKeep.items.find((i) => i.title === '同轴电缆')?.action, 'conflict')

    // 库里是容器、这次却当叶子抽出来（结构变了）：新正文是叶子正文不是导读，仍不能覆盖。
    // 这条单独列是因为 9-8 里「旧节点也没有子节点」，两个条件会互相兜住，
    // 少一条另一个就悄悄补位——变异时表现为「怎么改都不红」。
    const nowLeaf = merger.plan(root9.knowledge_id, [{ title: '信道', content: '完全换了一种说法' }])
    eq('9-9 库里是容器、这次是叶子 → 仍 conflict', nowLeaf.items.find((i) => i.title === '信道')?.action, 'conflict')

    // ---------------- §10 跨层认领：整形换了分组名，节点本身还是那个 ----------------
    // 真实事故（第二章二次抽取）：整形每轮都会重命名/增删中间层，
    //   计划里 56 个节点判 create，其中 31 个在库里标题**完全一样**——
    //   只因为父节点从「信息、信号与码元」变成了「信息表示与传输单位」。
    //   不认领的后果不是「多几个节点」，是每次重跑都把整章重建一遍。
    console.log('§10 整形改分组名：本节内同名唯一 → 认领并改挂')
    const root10 = svc.create({ title: '物理层（第二章）', content: '章导读' })
    const sec10 = svc.create({ title: '通信基础', content: '节导读', parent_id: root10.knowledge_id })
    const grp10 = svc.create({ title: '信息、信号与码元', content: '旧分组导读', parent_id: sec10.knowledge_id })
    const n10 = svc.create({ title: '数据与信号（Data and Signal）', content: '旧正文甲', parent_id: grp10.knowledge_id })
    const n10b = svc.create({ title: '码元与信息量（Symbol and Information Amount）', content: '旧正文乙', parent_id: grp10.knowledge_id })
    // 同节内两个同名（历史遗留/两处都抽到）→ 认不了，必须报歧义而不是随便挑一个
    svc.create({ title: '香农定理（Shannon Theorem）', content: 'A 说法', parent_id: grp10.knowledge_id })
    svc.create({ title: '香农定理（香农公式）', content: 'B 说法', parent_id: grp10.knowledge_id })
    // 另一个节里的同名节点：本节认领不能串台
    const sec10b = svc.create({ title: '本章小结', content: '小结导读', parent_id: root10.knowledge_id })
    const other10 = svc.create({ title: '数据与信号', content: '小结里的另一处', parent_id: sec10b.knowledge_id })

    const nodes10 = [
      {
        title: '通信基础',
        content: '节导读',
        children: [
          // 库里带英文括注、计划里不带 → 去括注后同名
          { title: '数据与信号', content: '旧正文甲' },
          // 括注内容换了 → 去括注后同名；正文完全另一版 → 冲突，但位置仍要跟新结构走
          { title: '码元与信息量（Symbol and Information Amount）', content: '完全不同的一版正文' },
          { title: '香农定理', content: '新说法' },
        ],
      },
    ]
    const plan10 = merger.plan(root10.knowledge_id, nodes10)
    const byId10 = new Map(plan10.items.map((i) => [i.knowledge_id, i]))
    const it10 = byId10.get(n10.knowledge_id)
    eq('10-1 去括注后认得同一节点（不是 create）', it10?.action, 'update')
    eq('10-2 记下旧父，供审计', it10?.moved_from, grp10.knowledge_id)
    check('10-3 理由写清是「改挂」不是「改写」', (it10?.reason ?? '').includes('改挂'), it10?.reason)
    eq('10-4 正文一致 → 只改挂不写正文', it10?.keep_content, true)
    const it10b = byId10.get(n10b.knowledge_id)
    eq('10-5 正文冲突 → 仍改挂，但保留库里正文', [it10b?.action, it10b?.keep_content], ['update', true])
    check('10-6 冲突改挂的理由说明正文没动', (it10b?.reason ?? '').includes('保留库里'), it10b?.reason)
    eq('10-7 本节内同名多条 → 不认领（按新建）', plan10.items.find((i) => i.title === '香农定理')?.action, 'create')
    check(
      '10-8 歧义要写进理由（不能静默随便挑一个）',
      (plan10.items.find((i) => i.title === '香农定理')?.reason ?? '').includes('无法判断'),
      plan10.items.find((i) => i.title === '香农定理')?.reason,
    )
    check('10-9 另一节的同名节点没被串台认领', !plan10.items.some((i) => i.knowledge_id === other10.knowledge_id), plan10.items.filter((i) => i.knowledge_id === other10.knowledge_id))
    eq('10-10 跨层计数', plan10.cross_level, 2)

    // 关掉开关 → 回到「同父才对」的保守行为（对照，证明 10-1 不是别的原因蒙对的）
    const plan10off = merger.plan(root10.knowledge_id, nodes10, { crossLevel: false })
    eq('10-11 关掉跨层 → 同一份输入回到 create', plan10off.items.find((i) => i.title === '数据与信号' && i.path.includes('通信基础'))?.action, 'create')

    // 落库：改挂必须真的写进 parent_id，正文一个字不能变
    const real10 = merger.apply(plan10, { dryRun: false })
    eq('10-12 执行无 mismatch', real10.mismatch, [])
    const after10 = svc.list()
    eq('10-13 节点真的挪到了节下', after10.find((k) => k.knowledge_id === n10.knowledge_id)?.parent_id, sec10.knowledge_id)
    eq('10-14 改挂时正文没被重写', after10.find((k) => k.knowledge_id === n10.knowledge_id)?.content, '旧正文甲')
    eq('10-15 冲突节点的正文也原样保留', after10.find((k) => k.knowledge_id === n10b.knowledge_id)?.content, '旧正文乙')
    eq('10-16 另一节那个节点没被挪走', after10.find((k) => k.knowledge_id === other10.knowledge_id)?.parent_id, sec10b.knowledge_id)

    // missing 必须在整棵树走完之后再算：先走进的分组不该把「后来被提到节级认领」的节点报成漏抽
    const sec10c = svc.create({ title: '编码与调制', content: '节导读', parent_id: root10.knowledge_id })
    const grp10c = svc.create({ title: '数字基带编码', content: '旧分组', parent_id: sec10c.knowledge_id })
    const n10c = svc.create({ title: '曼彻斯特编码', content: '正文', parent_id: grp10c.knowledge_id })
    const plan10c = merger.plan(root10.knowledge_id, [
      {
        title: '编码与调制',
        content: '节导读',
        children: [
          { title: '数字基带编码', content: '旧分组', children: [] },
          { title: '曼彻斯特编码', content: '正文' },
        ],
      },
    ])
    check(
      '10-17 被跨层认领的节点不再在原父层报 missing',
      !plan10c.items.some((i) => i.action === 'missing' && i.knowledge_id === n10c.knowledge_id),
      plan10c.items.filter((i) => i.knowledge_id === n10c.knowledge_id),
    )
    eq('10-18 认得出来（不是一个 update 加一条 missing）', plan10c.items.filter((i) => i.knowledge_id === n10c.knowledge_id).length, 1)

    // ---------------- §11 改挂防环 ----------------
    // 认领是「本节内同名唯一」，正常不会命中自己的后代；但真要发生，
    // parent_id 写成自引用之后，树的遍历与 JSON 序列化会直接卡死（整库不可用）。
    console.log('§11 改挂成环必须拦住')
    const cycRoot = svc.create({ title: '环根', content: '根' })
    const cycA = svc.create({ title: '甲', content: '甲正文', parent_id: cycRoot.knowledge_id })
    const cycB = svc.create({ title: '乙', content: '乙正文', parent_id: cycA.knowledge_id })
    const cycC = svc.create({ title: '丙', content: '丙正文', parent_id: cycB.knowledge_id })
    const cyclePlan: MergePlan = {
      parent_id: cycRoot.knowledge_id,
      counts: { create: 0, unchanged: 0, update: 1, conflict: 0, missing: 0 },
      items: [
        {
          action: 'update',
          path: '环根 / 甲',
          title: '甲',
          knowledge_id: cycA.knowledge_id,
          parent_id: cycC.knowledge_id, // 丙是甲的孙子 → 挂上去就成环
          reason: '跨层认领',
          new_chars: 3,
          old_chars: 3,
          moved_from: cycB.knowledge_id,
        },
      ],
      ops: [
        {
          action: 'update',
          item: {
            action: 'update',
            path: '环根 / 甲',
            title: '甲',
            knowledge_id: cycA.knowledge_id,
            parent_id: cycC.knowledge_id,
            reason: '跨层认领',
            new_chars: 3,
            old_chars: 3,
            moved_from: cycB.knowledge_id,
          },
          node: { title: '甲', content: '甲正文' },
        },
      ],
      missing_total: 0,
      cross_level: 1,
    }
    // 服务层也会拦（抛 KnowledgeMoveError），但那是抛在事务里 → 整批回滚。
    // 所以这里断言的是「**不抛** + 报成 mismatch」：坏的那条跳过，其余照写。
    let cycErr = ''
    let cycRes: { mismatch: string[] } = { mismatch: [] }
    try {
      cycRes = merger.apply(cyclePlan, { dryRun: false })
    } catch (e) {
      cycErr = (e as Error).message
    }
    check(
      '11-1 成环的改挂被拒绝，且不拖垮整批',
      cycErr === '' && cycRes.mismatch.some((m) => m.includes('后代的子节点')),
      { cycErr, mismatch: cycRes.mismatch },
    )
    eq('11-2 节点位置没动（没写成自引用）', svc.list().find((k) => k.knowledge_id === cycA.knowledge_id)?.parent_id, cycRoot.knowledge_id)
  } finally {
    closeDatabase()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows 上 sqlite 句柄可能还没释放，忽略 */
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail) process.exit(1)
}

void main()
