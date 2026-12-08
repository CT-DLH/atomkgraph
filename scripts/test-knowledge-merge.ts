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
import { relateContent, unionContent, childOverlap, KnowledgeMerger, buildKnowledgeTree, type MergePlan } from '../packages/core/src/ingest/knowledge-merge.js'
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
  // 真实数据（第6章）：`6.4.3SMTP 和 POP3` 汉字只有「和」一个、编号下又没有子节，
  // 靠 cjkCount≥2 会整节并进上一节（6.4.2 从 1053 字涨到 2798）。判据是「纯大写缩写」。
  // 变异：把 looksAcronym 去掉 → 1-16b 红；把「不含小写」去掉 → 1-16 红（GHz）。
  const acr2 = [
    '<!-- page 296 -->',
    '第6章应用层',
    '6.4电子邮件',
    '6.4.1电子邮件系统的组成结构',
    `${BODY}`,
    '6.4.2电子邮件格式与MIME',
    `${BODY}`,
    '6.4.3SMTP 和 POP3',
    `${BODY}`,
    '6.4.4本节习题精选',
    `${BODY}`,
  ].join('\n')
  const acr2Secs = flattenOutline(buildOutline(docOf(acr2)))
  const acr2Labels = acr2Secs.map((s) => s.label)
  check('1-16b 汉字只剩一个也认（6.4.3SMTP 和 POP3）', acr2Labels.includes('6.4.3'), acr2Labels)
  eq('1-16c 该节标题是缩写形态', acr2Secs.find((s) => s.label === '6.4.3')?.title, 'SMTP 和 POP3')

  // 按章切出来的清洗产物（vision-clean）：文档开头就是章标题，紧跟其后是「考纲内容」这类
  // 短条目，不是 ≥25 字的正文。早先 findBodyStart 会一路滑到第一个正文小节、把章标题切掉，
  // 于是 `--chapter 第3章` 报「没匹配到任何章」，列出的「可选」全是被当成章的 3.1/3.2…
  // 变异：去掉 findBodyStart 里的「开头 3 行有章标题就直接从它开始」→ 1-21/1-23 红
  const head = [
    '<!-- page 63 -->',
    '第3章数据链路层',
    '【考纲内容】',
    '（一）数据链路层的功能',
    '3.1数据链路层的功能',
    `${BODY}`,
    '3.1.1数据链路层所处的地位',
    `${BODY}`,
  ].join('\n')
  const tHead = buildOutline(docOf(head))
  eq('1-21 开头就是章标题时不被切掉', tHead[0]?.label, '第3章')
  eq('1-22 短条目之后的节仍挂在章上', tHead[0]?.children.length, 1)
  eq('1-23 --chapter 第3章 能选中开头这章', selectChapters(tHead, '第3章').length, 1)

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
    // 导读长度按真实数据来（库里实测 100~1300 字）：十几字的样例会让「兜底导读」的字数下限
    // 判别失效——那种长度本身就该被当成生成失败的兜底，不该拿来当正例。
    const g = (s: string): string => s.repeat(6) // 每个样例约 100~150 字
    const root9 = svc.create({ title: '物理层', content: g('章导读（旧）。') })
    const sec9 = svc.create({ title: '传输介质', content: g('旧导读讲双绞线与同轴电缆。'), parent_id: root9.knowledge_id })
    svc.create({ title: '双绞线', content: '双绞线正文', parent_id: sec9.knowledge_id })
    const leaf9 = svc.create({ title: '同轴电缆', content: '同轴电缆旧正文', parent_id: sec9.knowledge_id })
    // 手工改过的容器：edit_count > 0
    const hand9 = svc.create({ title: '物理层设备', content: g('手工整理的导读。'), parent_id: root9.knowledge_id })
    svc.create({ title: '中继器', content: '中继器正文', parent_id: hand9.knowledge_id })
    svc.update(hand9.knowledge_id, { content: g('手工整理过一遍的导读，措辞是我自己定的。') })

    const nodes9 = [
      {
        title: '传输介质',
        content: g('新导读（换了一批子节点后的说法）。'),
        children: [
          { title: '双绞线', content: '双绞线正文' },
          { title: '同轴电缆', content: '同轴电缆新正文' },
        ],
      },
      { title: '物理层设备', content: '又一份机器导读，讲清设备在体系里的位置。'.repeat(6), children: [{ title: '中继器', content: '中继器正文' }] },
    ]
    const plan9 = merger.plan(root9.knowledge_id, nodes9)
    const by9 = new Map(plan9.items.map((i) => [i.title, i]))
    eq('9-1 容器 differ → update（不再卡在 conflict）', by9.get('传输介质')?.action, 'update')
    check('9-2 update 的理由写清是导读刷新', (by9.get('传输介质')?.reason ?? '').includes('导读'), by9.get('传输介质')?.reason)
    eq('9-3 手工编辑过的容器 → conflict（不能冲掉人写的）', by9.get('物理层设备')?.action, 'conflict')
    eq('9-4 叶子仍然严格：各有独有 → conflict', by9.get('同轴电缆')?.action, 'conflict')

    // 旧正文更全（old_wider）：容器也要能覆盖——第一章就是这么卡住的
    const wideBase = '旧导读很长很长，包含了这次新导读的全部内容。'.repeat(4)
    const wide9 = svc.create({ title: '信道', content: wideBase + '还多一段额外的补充说明。'.repeat(2), parent_id: root9.knowledge_id })
    svc.create({ title: '香农', content: '香农正文', parent_id: wide9.knowledge_id })
    const planWide = merger.plan(root9.knowledge_id, [
      { title: '信道', content: wideBase, children: [{ title: '香农', content: '香农正文' }] },
    ])
    eq('9-5 容器 old_wider → update（不是 unchanged）', planWide.items.find((i) => i.title === '信道')?.action, 'update')

    // 关掉开关后回到保守行为
    const planOff = merger.plan(root9.knowledge_id, nodes9, { containerRefresh: false })
    eq('9-6 关掉刷新 → 容器回到 conflict', planOff.items.find((i) => i.title === '传输介质')?.action, 'conflict')
    const planOffWide = merger.plan(
      root9.knowledge_id,
      [{ title: '信道', content: wideBase, children: [{ title: '香农', content: '香农正文' }] }],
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
    // 这一组测的是「认得出来 + 跟着新结构改挂」，所以显式打开 reparent
    // （默认关着：合并进现有树时，认领到的节点留在原位，只并正文）
    const plan10 = merger.plan(root10.knowledge_id, nodes10, { reparent: true })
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
    // 只改挂（正文一个字没写）时标题绝不能跟着换
    eq('10-12 正文一致的改挂不带标题变更', it10?.rename_to, undefined)
    eq('10-13 冲突改挂也不带标题变更', it10b?.rename_to, undefined)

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

  console.log('§12 挂载点本身就是这一章：不许再建一层同名子节点')
  {
    const db2Dir = mkdtempSync(join(tmpdir(), 'akg-self-'))
    const db2 = openDatabase(join(db2Dir, 'k.db'))
    try {
      const s2 = new KnowledgeService(db2)
      const ch = s2.create({ title: '数据链路层', content: '本章讲链路层的成帧、差错控制、介质访问与局域网。' })
      // 材料抽出来的章节点，标题与挂载点一模一样
      const nodes = [
        {
          title: '数据链路层',
          content: '本章导读（新材料重写版，长度足够不被判成兜底）。',
          children: [
            { title: '数据链路层的功能', content: '讲链路层提供的服务与功能划分。' },
            { title: '组帧', content: '讲帧定界与透明传输的几种做法。' },
          ],
        },
      ]
      const plan = new KnowledgeMerger(db2).plan(ch.knowledge_id, nodes, { reportMissing: false })
      eq('12-1 章节点本身不新建', plan.counts.create, 2)
      eq('12-2 两个子节建在该章下面', plan.items.filter((i) => i.action === 'create').map((i) => i.parent_id), [ch.knowledge_id, ch.knowledge_id])
      check(
        '12-3 路径里没有相邻重复的章名',
        !plan.items.some((i) => {
          const segs = i.path.split(' / ')
          return segs.some((s, idx) => idx > 0 && s === segs[idx - 1])
        }),
        plan.items.map((i) => `${i.action}:${i.path}`),
      )
    } finally {
      closeDatabase()
      try {
        rmSync(db2Dir, { recursive: true, force: true })
      } catch {
        /* 同上 */
      }
    }
  }

  console.log('§13 容器导读刷新要防「导读生成失败」的兜底冲掉正文')
  {
    // 独立库，避免与前文的数据互相影响
    const db3Dir = mkdtempSync(join(tmpdir(), 'akg-guide-'))
    const db3 = openDatabase(join(db3Dir, 'k.db'))
    try {
      const s3 = new KnowledgeService(db3)
      const root3 = s3.create({ title: '第2章', content: '章根。' })
      const long = '这是一段很长的导读。'.repeat(40) // 约 400 字
      const ch3 = s3.create({ title: '物理层', content: long, parent_id: root3.knowledge_id })
      s3.create({ title: '已有的小节', content: '已有小节的正文。', parent_id: ch3.knowledge_id })

      // 新材料这一章导读生成失败，正文退化成十几字的兜底，但子节点是新的
      const shrunk = [
        {
          title: '物理层',
          content: '本节包含：传输介质、编码与调制。',
          children: [{ title: '编码与调制', content: '讲几种编码方式。' }],
        },
      ]
      const plan = new KnowledgeMerger(db3).plan(root3.knowledge_id, shrunk, { reportMissing: false })
      const chItem = plan.items.find((i) => i.knowledge_id === ch3.knowledge_id)!
      check('13-1 短导读不覆盖长导读（保留库里那份）', chItem.action !== 'update' || chItem.keep_content === true, {
        action: chItem.action,
        keep_content: chItem.keep_content,
      })
      // 对照：同样场景，导读长度够长时应当刷新
      const full = [
        {
          title: '物理层',
          content: '这是一段重新生成的完整导读。'.repeat(20),
          children: [{ title: '编码与调制', content: '讲几种编码方式。' }],
        },
      ]
      const plan2 = new KnowledgeMerger(db3).plan(root3.knowledge_id, full, { reportMissing: false })
      const chItem2 = plan2.items.find((i) => i.knowledge_id === ch3.knowledge_id)!
      eq('13-2 长度够时照常刷新（旧版未人工编辑）', chItem2.action, 'update')
      check('13-3 刷新时不再保留旧正文', chItem2.keep_content !== true)

      // ③ 只卡绝对字数不够：新导读 100 字（过 80 的下限），但只到旧版 300 字的 1/3。
      //    这种「短了一大截」的多半是模型压缩过的摘要，不是同等的导读，仍不该覆盖。
      const chLong = s3.create({ title: '数据链路层', content: '旧'.repeat(300), parent_id: root3.knowledge_id })
      s3.create({ title: '旧小节', content: '旧小节正文。', parent_id: chLong.knowledge_id })
      const plan3 = new KnowledgeMerger(db3).plan(root3.knowledge_id, [
        { title: '数据链路层', content: '新'.repeat(100), children: [{ title: '新小节', content: '新小节正文。' }] },
      ], { reportMissing: false })
      const item3 = plan3.items.find((i) => i.knowledge_id === chLong.knowledge_id)!
      check('13-4 明显短一截的导读不刷新（比例不到六成）', item3.action !== 'update' || item3.keep_content === true, {
        action: item3.action,
      })
    } finally {
      closeDatabase()
      try {
        rmSync(db3Dir, { recursive: true, force: true })
      } catch {
        /* 同上 */
      }
    }
  }
  console.log('§14 库里那份不全就用新材料覆盖（但要挡住「更长=更全」的误判）')
  {
    const db4Dir = mkdtempSync(join(tmpdir(), 'akg-adopt-'))
    const db4 = openDatabase(join(db4Dir, 'k.db'))
    try {
      const s4 = new KnowledgeService(db4)
      const root4 = s4.create({ title: '第3章', content: '章根。' })
      const old200 = s4.create({ title: '甲概念', content: '库'.repeat(200), parent_id: root4.knowledge_id })
      const oldLong = s4.create({ title: '乙概念', content: '库'.repeat(1287), parent_id: root4.knowledge_id })
      // 小容器：旧导读 31 字，新正文是 21 字兜底，两边都有子节点
      const small = s4.create({ title: '丙小节', content: '丙'.repeat(31), parent_id: root4.knowledge_id })
      s4.create({ title: '丙的旧子节点', content: '旧子节点正文。', parent_id: small.knowledge_id })

      // ① 新正文 360 字 vs 库里 200 字：字面不包含，但明显更全 → 覆盖
      const p1 = new KnowledgeMerger(db4).plan(root4.knowledge_id, [
        { title: '甲概念', content: '新'.repeat(360) },
      ], { reportMissing: false })
      const i1 = p1.items.find((i) => i.knowledge_id === old200.knowledge_id)!
      eq('14-1 新正文明显更全 → update', i1.action, 'update')
      check('14-2 这条 update 真的要写正文（不是只改挂）', i1.keep_content !== true)
      eq('14-3 理由里点明是「更全」而不是「冲突」', /更全/.test(i1.reason), true)

      // ② 新正文 260 字 vs 库里 200 字：只多 30%，不到 1.5 倍 → 仍按冲突保留旧版
      const p2 = new KnowledgeMerger(db4).plan(root4.knowledge_id, [
        { title: '甲概念', content: '新'.repeat(260) },
      ], { reportMissing: false })
      const i2 = p2.items.find((i) => i.knowledge_id === old200.knowledge_id)!
      eq('14-4 只略长一点点不算更全，仍 conflict', i2.action, 'conflict')

      // ③ 章级：新 259 字 vs 库里 1287 字 → 绝不覆盖（实测那章是人工扩写过的）
      const p3 = new KnowledgeMerger(db4).plan(root4.knowledge_id, [
        { title: '乙概念', content: '新'.repeat(259) },
      ], { reportMissing: false })
      const i3 = p3.items.find((i) => i.knowledge_id === oldLong.knowledge_id)!
      eq('14-5 新正文更短时不覆盖', i3.action === 'conflict' || i3.keep_content === true, true)

      // ④ 小容器的 21 字兜底 vs 31 字旧导读：比例 0.68 够、绝对字数不够 → 保留旧版
      const p4 = new KnowledgeMerger(db4).plan(root4.knowledge_id, [
        {
          title: '丙小节',
          content: '兜'.repeat(21),
          children: [{ title: '丙的新子节点', content: '新子节点正文。' }],
        },
      ], { reportMissing: false })
      const i4 = p4.items.find((i) => i.knowledge_id === small.knowledge_id)!
      check('14-6 兜底导读不覆盖（比例过关但字数不够）', i4.action !== 'update' || i4.keep_content === true, {
        action: i4.action,
        keep_content: i4.keep_content,
      })
      eq('14-7 理由说明是「导读太短」', /导读/.test(i4.reason), true)
    } finally {
      closeDatabase()
      try {
        rmSync(db4Dir, { recursive: true, force: true })
      } catch {
        /* 同上 */
      }
    }
  }
  console.log('§15 正文换新时标题同步换新（旧标题进版本历史，可回滚）')
  {
    const db5Dir = mkdtempSync(join(tmpdir(), 'akg-rename-'))
    const db5 = openDatabase(join(db5Dir, 'k.db'))
    try {
      const s5 = new KnowledgeService(db5)
      const root5 = s5.create({ title: '数据链路层', content: '章根。' })
      const old5 = s5.create({
        title: '链路、数据链路与帧的基本概念',
        content: '库'.repeat(180),
        parent_id: root5.knowledge_id,
      })
      const m5 = new KnowledgeMerger(db5)

      // A：语义 same → 新正文明显更全 → 覆盖。标题必须一起换，否则留下「旧标题 + 新正文」
      const pA = m5.plan(root5.knowledge_id, [
        { uid: 'uA', title: '点对点信道基本概念', content: '新'.repeat(420) },
      ], {
        reportMissing: false,
        semantic: new Map([
          ['uA', { relation: 'same', target_ids: [old5.knowledge_id], reason: '同一个知识' }],
        ]),
      })
      const iA = pA.items.find((i) => i.knowledge_id === old5.knowledge_id)!
      eq('15-1 正文被覆盖', iA.action, 'update')
      eq('15-2 新标题写进计划', iA.rename_to, '点对点信道基本概念')
      eq('15-3 旧标题留痕供审阅', iA.old_title, '链路、数据链路与帧的基本概念')
      check('15-4 不是只改挂', iA.keep_content !== true)

      m5.apply(pA, { dryRun: false })
      const after = s5.get(old5.knowledge_id)
      eq('15-5 落库后标题真换了', after?.title, '点对点信道基本概念')
      eq('15-6 落库后正文真换了', after?.content.length, 420)
      const oldSnap = s5.listRevisions(old5.knowledge_id).find((r) => {
        try {
          return (JSON.parse(r.snapshot) as { title?: string }).title === '链路、数据链路与帧的基本概念'
        } catch {
          return false
        }
      })
      check('15-7 版本历史里存着旧标题', oldSnap !== undefined)
      if (oldSnap) {
        s5.rollback(old5.knowledge_id, oldSnap.revision_id)
        eq('15-8 回滚把标题还原', s5.get(old5.knowledge_id)?.title, '链路、数据链路与帧的基本概念')
      }

      // B：只差英文括注 → 视为同一个名字，不写库（防 LLM 每轮措辞抖动）
      const oldB = s5.create({ title: '帧（Frame）', content: '库'.repeat(180), parent_id: root5.knowledge_id })
      const pB = m5.plan(root5.knowledge_id, [{ title: '帧', content: '新'.repeat(420) }], { reportMissing: false })
      const iB = pB.items.find((i) => i.knowledge_id === oldB.knowledge_id)!
      eq('15-9 正文确实被覆盖了', iB.action, 'update')
      eq('15-10 只差括注不改名', iB.rename_to, undefined)

      // C：冲突保留旧版 → 标题也不能动
      const oldC = s5.create({ title: '甲概念', content: '库'.repeat(200), parent_id: root5.knowledge_id })
      const pC = m5.plan(root5.knowledge_id, [{ title: '甲概念', content: '新'.repeat(260) }], { reportMissing: false })
      eq('15-11 conflict 不改标题', pC.items.find((i) => i.knowledge_id === oldC.knowledge_id)?.rename_to, undefined)

      // D：正文一致（unchanged）→ 没有正文变更，自然不改名
      const oldD = s5.create({ title: '乙概念', content: '完全一致的正文。', parent_id: root5.knowledge_id })
      const pD = m5.plan(root5.knowledge_id, [{ title: '乙概念', content: '完全一致的正文。' }], { reportMissing: false })
      eq('15-12 unchanged 不改标题', pD.items.find((i) => i.knowledge_id === oldD.knowledge_id)?.rename_to, undefined)
    } finally {
      closeDatabase()
      try {
        rmSync(db5Dir, { recursive: true, force: true })
      } catch {
        /* 同上 */
      }
    }
  }

  console.log('§16 段落级并集：保留库里原文，只追加新材料独有的段落')
  {
    const oldTxt =
      '数据链路层把网络层交下来的 IP 数据报封装成帧，并在帧的首部和尾部加上控制信息。\n\n' +
      '帧定界的作用是让接收端能从比特流中识别出一个帧的开始和结束。'
    const newTxt =
      '数据链路层把网络层交下来的 IP 数据报封装成帧，帧的首部和尾部各加上控制信息。\n\n' +
      '帧定界让接收端能从比特流中识别出一个帧的开始和结束。\n\n' +
      '透明传输要求无论数据是什么样的比特组合，都能按照原样传送给接收端，接收端不会把数据里的定界符误判成帧边界。'
    const u = unionContent(oldTxt, newTxt)
    eq('16-1 只追加「库里没有的」那一段', u.added_blocks, 1)
    check('16-2 库里原文一字不动地保留在开头', u.content.startsWith(oldTxt), u.content.slice(0, 80))
    check('16-3 追加的确实是新内容', u.content.includes('透明传输要求'))
    eq('16-4 被改写过的旧段落不重复追加', (u.content.match(/数据链路层把网络层/g) ?? []).length, 1)
    check('16-5 返回整体重合度供上层判断', u.overlap > 0.3, u.overlap)

    // 完全不相干：重合度低于门槛 → 不合并（多半是错配，留给人工）
    eq('16-6 完全不相干 → 不合并', unionContent('甲'.repeat(80), '乙'.repeat(80)).added_blocks, 0)
    // 新材料比库里窄：没有可追加的
    eq(
      '16-7 新材料更窄 → 不动',
      unionContent(oldTxt, '帧定界的作用是让接收端识别帧的开始和结束。').added_blocks,
      0,
    )

    // 全覆盖模式：整段重写导致字面重合 <0.3，普通模式不合并，全覆盖模式仍追加独有段
    const rewriteOld = '发送方维护发送窗口，按序收到确认后窗口前移，允许继续发送新帧。'
    const rewriteNew =
      '窗口机制让发送端在未获全部确认时可连续发出一组帧，接收端用接收窗口筛选合法序号。\n\n' +
      '选择重传协议只重传出错或超时的单个帧，需要更大的接收缓冲区。'
    eq('16-8 整段重写：普通模式因低重合不追加', unionContent(rewriteOld, rewriteNew).added_blocks, 0)
    const full = unionContent(rewriteOld, rewriteNew, { skipOverlapGate: true })
    check('16-9 全覆盖模式仍追加新段', full.added_blocks > 0, full.added_blocks)
    check('16-10 库里原文保留', full.content.startsWith(rewriteOld), full.content.slice(0, 60))
  }

  console.log('§17 计划：同名叶子各有独有 → update 合并（不新建、不改标题）')
  {
    const dirU = mkdtempSync(join(tmpdir(), 'akg-union-'))
    const dbU = openDatabase(join(dirU, 'k.db'))
    try {
      const oldTxt =
        '数据链路层把网络层交下来的 IP 数据报封装成帧，并在帧的首部和尾部加上控制信息。\n\n' +
        '帧定界的作用是让接收端能从比特流中识别出一个帧的开始和结束。'
      const newTxt =
        '数据链路层把网络层交下来的 IP 数据报封装成帧，帧的首部和尾部各加上控制信息。\n\n' +
        '帧定界让接收端能从比特流中识别出一个帧的开始和结束。\n\n' +
        '透明传输要求无论数据是什么样的比特组合，都能按照原样传送给接收端，接收端不会把数据里的定界符误判成帧边界。'
      const sU = new KnowledgeService(dbU)
      const rootU = sU.create({ title: '数据链路层', content: '章根。' })
      const oldU = sU.create({ title: '透明传输', content: oldTxt, parent_id: rootU.knowledge_id })
      const mU = new KnowledgeMerger(dbU)
      const pU = mU.plan(rootU.knowledge_id, [{ title: '透明传输', content: newTxt }], { reportMissing: false })
      const it = pU.items.find((i) => i.knowledge_id === oldU.knowledge_id)!
      const merged = it.merged_content ?? ''
      eq('17-1 命中现有节点而非新建', it.action, 'update')
      check('17-2 计划里带合并后的正文', merged.includes('透明传输要求'), it.reason)
      check('17-3 合并正文包含库里原文', merged.startsWith(oldTxt))
      eq('17-4 合并时保留库里标题', it.rename_to, undefined)
      eq('17-5 没有新建节点', pU.counts.create, 0)
      mU.apply(pU, { dryRun: false })
      eq('17-6 落库写的就是计划里的合并正文', sU.get(oldU.knowledge_id)?.content, it.merged_content)
      eq('17-7 标题没变', sU.get(oldU.knowledge_id)?.title, '透明传输')

      // 语义 same 命中「标题不同」的节点：合并时也必须保留库里标题
      // （否则「库里原文 + 新材料」会装着新标题，旧标题对应的内容还在，标题却消失了）
      const oldV = sU.create({ title: '差错控制', content: oldTxt, parent_id: rootU.knowledge_id })
      const pV = mU.plan(rootU.knowledge_id, [{ uid: 'uV', title: '差错控制机制', content: newTxt }], {
        reportMissing: false,
        semantic: new Map([['uV', { relation: 'same', target_ids: [oldV.knowledge_id], reason: '同一个知识' }]]),
      })
      const itV = pV.items.find((i) => i.knowledge_id === oldV.knowledge_id)!
      check('17-8 语义命中且标题不同 → 仍走合并', (itV.merged_content ?? '').includes('透明传输要求'), itV.reason)
      eq('17-9 合并时保留库里标题（不 rename）', itV.rename_to, undefined)

      // 全覆盖模式：正文整段重写（字面重合 <0.3），默认应追加而非判冲突；关掉则仍冲突
      const oldR = '发送方维护发送窗口，按序收到确认后窗口前移，允许继续发送新帧。'
      const newR =
        '窗口机制让发送端在未获全部确认时可连续发出一组帧，接收端用接收窗口筛选合法序号。\n\n' +
        '选择重传协议只重传出错或超时的单个帧，需要更大的接收缓冲区。'
      const oldRU = sU.create({ title: '窗口机制', content: oldR, parent_id: rootU.knowledge_id })
      const pDef = mU.plan(rootU.knowledge_id, [{ title: '窗口机制', content: newR }], { reportMissing: false, fullCoverage: true })
      const itDef = pDef.items.find((i) => i.knowledge_id === oldRU.knowledge_id)!
      eq('17-10 全覆盖开：整段重写仍 update', itDef.action, 'update')
      check('17-11 追加了新材料独有段', (itDef.merged_content ?? '').includes('选择重传协议'), itDef.reason)
      check('17-12 库里原文保留', (itDef.merged_content ?? '').startsWith(oldR), itDef.reason)

      const pOff = mU.plan(rootU.knowledge_id, [{ title: '窗口机制', content: newR }], {
        reportMissing: false, fullCoverage: false,
      })
      const itOff = pOff.items.find((i) => i.knowledge_id === oldRU.knowledge_id)!
      eq('17-13 关掉全覆盖：低重合判 conflict', itOff.action, 'conflict')
      eq('17-14 关掉时正文不动', itOff.merged_content, undefined)
      // 默认（不传）保持旧行为：只有 unified 增量流水线显式开 fullCoverage
      const pDef2 = mU.plan(rootU.knowledge_id, [{ title: '窗口机制', content: newR }], { reportMissing: false })
      const itDef2 = pDef2.items.find((i) => i.knowledge_id === oldRU.knowledge_id)!
      eq('17-15 默认仍是 conflict（增量流水线才显式开全覆盖）', itDef2.action, 'conflict')

      // 容器节点（库里+新材料都有子节点）正文不同 → 全覆盖下也追加，不留 conflict
      // （第 3 章 21 条冲突里 20 条是容器，之前被 !bothContainers 挡住）
      const oldCont = sU.create({ title: '局域网概述', content: '局域网覆盖较小地理范围，通常由一个组织拥有。', parent_id: rootU.knowledge_id })
      sU.create({ title: '以太网', content: '以太网子节点', parent_id: oldCont.knowledge_id })
      const pCont = mU.plan(rootU.knowledge_id, [{
        title: '局域网概述', content: '局域网把一个房间或校园内的设备连起来，覆盖范围通常在几米到十几公里之间，由单一组织管理和维护，与广域网相比具有更高的数据传输速率和更低的误码率。',
        children: [{ title: '无线局域网', content: 'WiFi 子节点' }],
      }], { reportMissing: false, fullCoverage: true })
      const itCont = pCont.items.find((i) => i.knowledge_id === oldCont.knowledge_id)!
      eq('17-16 容器正文不同 → 全覆盖追加（非 conflict）', itCont.action, 'update')
      check('17-17 容器追加保留库里原文', (itCont.merged_content ?? '').startsWith('局域网覆盖较小地理范围'), itCont.reason)
      check('17-18 容器追加了新材料正文', (itCont.merged_content ?? '').includes('把一个房间或校园'), itCont.reason)
    } finally {
      closeDatabase()
      try {
        rmSync(dirU, { recursive: true, force: true })
      } catch {
        /* Windows 上 sqlite 句柄可能还没释放，忽略 */
      }
    }
  }
  console.log('§18 容器签名：重合度算对，且容器不抢自己子节点的叶子')
  {
    const dirW = mkdtempSync(join(tmpdir(), 'akg-sig-'))
    const dbW = openDatabase(join(dirW, 'k.db'))
    try {
      // ① childOverlap 必须拿「另一侧」查：small 选到 b 时还查 b 会恒等 1.0
      eq('18-1 不相交 → 0（不是 1.0）', childOverlap(new Set(['a', 'b', 'c']), new Set(['x', 'y'])), 0)
      eq('18-2 小侧全命中 → 1', childOverlap(new Set(['a', 'b']), new Set(['a', 'b', 'c'])), 1)
      eq('18-3 小侧命中一半 → 0.5', childOverlap(new Set(['a', 'z']), new Set(['a', 'b', 'c'])), 0.5)

      const sW = new KnowledgeService(dbW)
      const rootW = sW.create({ title: '链路层', content: '章根。' })
      // 库里：组帧 → 叶子「字符计数法」；新结构把这一节提成了容器，子节点才装正文
      const frame = sW.create({ title: '组帧', content: '组帧导读', parent_id: rootW.knowledge_id })
      const charOld = sW.create({ title: '字符计数法', content: '库里正文', parent_id: frame.knowledge_id })
      // 另一个不相干容器，用来验证签名不会乱认
      const otherW = sW.create({ title: '链路虚拟化', content: '虚拟化导读', parent_id: rootW.knowledge_id })
      sW.create({ title: 'ATM与MPLS', content: '甲', parent_id: otherW.knowledge_id })
      sW.create({ title: 'Cerf 体系', content: '乙', parent_id: otherW.knowledge_id })

      const mW = new KnowledgeMerger(dbW)
      // 容器「字符计数法」与库里那个叶子**同父同名**，会走结构匹配直接认领；
      // 护栏必须让它让开，否则真正的同名子节点只能重复新建
      const pW = mW.plan(
        rootW.knowledge_id,
        [
          {
            title: '组帧',
            content: '组帧导读',
            children: [
              {
                title: '字符计数法',
                content: '字符计数法导读',
                children: [{ title: '字符计数法（Character Counting Method）', content: '字符计数法正文' }],
              },
            ],
          },
        ],
        { reportMissing: false },
      )
      const container = pW.items.find((i) => i.title === '字符计数法' && i.parent_id === frame.knowledge_id)!
      const leaf = pW.items.find((i) => i.title === '字符计数法（Character Counting Method）')!
      eq('18-4 容器不认领本该属于子节点的叶子（自己是 create）', container.action, 'create')
      eq('18-5 叶子凭同名认领库节点', leaf.knowledge_id, charOld.knowledge_id)
      eq('18-6 叶子不是重复新建', leaf.action === 'create', false)

      // ② 容器签名不该乱认：新容器子节点与旧容器毫无交集
      const pW2 = mW.plan(rootW.knowledge_id, [
        {
          title: '局域网',
          content: '局域网导读',
          children: [
            { title: '以太网与 IEEE 802.3', content: '甲' },
            { title: 'IEEE 802.11 无线局域网', content: '乙' },
            { title: 'VLAN 基本概念', content: '丙' },
          ],
        },
      ])
      const lan = pW2.items.find((i) => i.title === '局域网')!
      eq('18-7 子节点零交集 → 不认领任何旧容器', lan.knowledge_id, undefined)
      eq('18-8 也不会被认成「链路虚拟化」', lan.action, 'create')

      // ③ 长正文、措辞不同但讲的是同一件事 → unchanged（不是 conflict）
      const longOld =
        '以太网帧由目的地址、源地址、类型字段、数据字段和帧检验序列五部分组成。' +
        '目的地址和源地址各占 6 个字节，类型字段占 2 个字节，用来标明上层使用的协议。' +
        '数据字段长度在 46 到 1500 字节之间，不足 46 字节时要填充到最小帧长。' +
        '帧检验序列占 4 个字节，检验范围从目的地址一直到数据字段结束，不包括前导码。' +
        '由于最小帧长为 64 字节、最大帧长为 1518 字节，以太网的有效载荷效率随帧长增大而提高。'
      // 同一件事的另一种写法：只有零星几个字不同（并集算不出够 40 字的新段落）
      const longNew = longOld.replace('五部分组成', '共五个字段组成').replace('用来标明上层使用的协议', '标明上层协议')
      const oldF = sW.create({ title: '以太网帧结构', content: longOld, parent_id: rootW.knowledge_id })
      const pW3 = mW.plan(rootW.knowledge_id, [{ title: '以太网帧结构', content: longNew }], { reportMissing: false })
      const itF = pW3.items.find((i) => i.knowledge_id === oldF.knowledge_id)!
      eq('18-9 长正文措辞不同但内容已覆盖 → unchanged', itF.action, 'unchanged')
      check('18-10 理由写清「已覆盖」而不是「需人工合并」', (itF.reason ?? '').includes('已覆盖'), itF.reason)

      // ④ 讲的是两件事（字面重合低）→ 仍 conflict
      const oldG = sW.create({
        title: '争用期与最短帧长',
        content:
          'CSMA/CD 的争用期是 2τ，即端到端传播时延的两倍。以太网取 51.2 微秒为争用期长度，' +
          '在 10Mb/s 的速率下可发送 512 比特也就是 64 字节数据。凡长度小于 64 字节的帧都是无效帧。',
        parent_id: rootW.knowledge_id,
      })
      const pW4 = mW.plan(rootW.knowledge_id, [{ title: '争用期与最短帧长', content: longNew }], {
        reportMissing: false,
      })
      const itG = pW4.items.find((i) => i.knowledge_id === oldG.knowledge_id)!
      eq('18-11 讲的不是一回事 → 仍 conflict', itG.action, 'conflict')

      // ⑤ 跨节同名：本节子树里找不到，但全章只有一个同名节点 → 认领并改挂，不重复新建
      //    （实测：新材料把「时隙ALOHA协议」放进「随机访问MAC」，库里它在「局域网技术」下）
      const mac = sW.create({ title: '多路访问控制协议', content: '访问控制导读。', parent_id: rootW.knowledge_id })
      const randomMac = sW.create({ title: '随机访问MAC协议', content: '随机访问导读。', parent_id: mac.knowledge_id })
      sW.create({ title: 'CSMA协议', content: 'CSMA 正文', parent_id: randomMac.knowledge_id })
      const lanSec = sW.create({ title: '局域网技术', content: '局域网导读。', parent_id: rootW.knowledge_id })
      const alohaOld = sW.create({ title: '时隙ALOHA协议', content: '时隙 ALOHA 正文', parent_id: lanSec.knowledge_id })
      const pW5 = mW.plan(
        rootW.knowledge_id,
        [
          {
            title: '多路访问控制协议',
            content: '访问控制导读。',
            children: [
              {
                title: '随机访问MAC协议',
                content: '随机访问导读。',
                children: [{ title: '时隙ALOHA协议', content: '时隙 ALOHA 正文' }],
              },
            ],
          },
        ],
        { reportMissing: false, reparent: true },
      )
      const itH = pW5.items.find((i) => i.knowledge_id === alohaOld.knowledge_id)
      check(
        '18-12 本节子树没有、全章同名唯一 → 认领（不重复新建）',
        !!itH,
        pW5.items.map((i) => `${i.title}:${i.action}`).join(' | '),
      )
      eq('18-13 认领后改挂到新材料给的父节点下', itH?.parent_id, randomMac.knowledge_id)
      eq('18-14 记下原位置，回滚能搬回去', itH?.moved_from, lanSec.knowledge_id)
      check('18-15 理由写明是跨节认领', (itH?.reason ?? '').includes('跨节'), itH?.reason)

      // ⑥ 全章有两处同名（都不在本节下）→ 不猜，按新建（宁可多一份也不搬错）
      const lan2 = sW.create({ title: '以太网', content: '以太网导读。', parent_id: rootW.knowledge_id })
      const cd1 = sW.create({ title: 'CSMA/CD协议', content: '甲', parent_id: lanSec.knowledge_id })
      sW.create({ title: 'CSMA/CD协议', content: '乙', parent_id: lan2.knowledge_id })
      const pW6 = mW.plan(
        rootW.knowledge_id,
        [
          {
            title: '多路访问控制协议',
            content: '访问控制导读。',
            children: [
              {
                title: '随机访问MAC协议',
                content: '随机访问导读。',
                children: [{ title: 'CSMA/CD协议', content: '丙' }],
              },
            ],
          },
        ],
        { reportMissing: false },
      )
      const itI = pW6.items.find((i) => i.title === 'CSMA/CD协议')
      eq('18-16 全章两处同名 → 不认领（按新建）', itI?.knowledge_id, undefined)
      eq('18-17 不会随便挑一个搬过来', itI?.moved_from, undefined)
      check('18-18 理由写明「无法判断挂哪个」', (itI?.reason ?? '').includes('无法判断'), itI?.reason)
      eq('18-19 两处同名节点都没被认领（不搬错）', pW6.items.some((i) => i.knowledge_id === cd1.knowledge_id), false)

      // ⑦ 容器抢「孙子层」的叶子：语义判 same 也要让开，否则真正的叶子只能重复新建
      const errCtl = sW.create({ title: '差错检测与纠正', content: '差错控制导读。', parent_id: rootW.knowledge_id })
      const hamming = sW.create({
        title: '汉明距离与检错纠错能力',
        content: '汉明距离正文',
        parent_id: errCtl.knowledge_id,
      })
      const pW7 = mW.plan(
        rootW.knowledge_id,
        [
          {
            uid: 'c7',
            title: '差错控制',
            content: '差错控制导读。',
            children: [
              {
                title: '纠错编码',
                content: '纠错编码导读。',
                children: [{ title: '汉明距离与检错纠错能力', content: '汉明距离正文' }],
              },
            ],
          },
        ],
        {
          reportMissing: false,
          reparent: true,
          semantic: new Map([
            ['c7', { relation: 'same', target_ids: [hamming.knowledge_id], reason: '都在讲码距与检错纠错' }],
          ]),
        },
      )
      const itCtl = pW7.items.find((i) => i.title === '差错控制')
      eq('18-20 容器不认领孙子层的叶子（自己新建）', itCtl?.action, 'create')
      const itHam = pW7.items.find((i) => i.title === '汉明距离与检错纠错能力')
      eq('18-21 孙子层的同名叶子认领库节点', itHam?.knowledge_id, hamming.knowledge_id)
      eq('18-22 记下原父，回滚能搬回', itHam?.moved_from, errCtl.knowledge_id)

      // ⑧ 语义抢「同名正主」的节点：库里只有一个「信道利用率」，新树里另有一个同名的，
      //    语义命中的那个（讲分析）不该把它认领走
      const util = sW.create({ title: '信道利用率', content: '利用率正文', parent_id: rootW.knowledge_id })
      const pW8 = mW.plan(
        rootW.knowledge_id,
        [
          { uid: 'c8', title: '利用率分析与停等', content: '分析正文' },
          { title: '信道利用率', content: '利用率正文' },
        ],
        {
          reportMissing: false,
          semantic: new Map([['c8', { relation: 'same', target_ids: [util.knowledge_id], reason: '都在讲利用率' }]]),
        },
      )
      const itA8 = pW8.items.find((i) => i.title === '利用率分析与停等')
      eq('18-23 有同名正主时语义不抢占（自己新建）', itA8?.action, 'create')
      check('18-24 理由写明「不抢占」', (itA8?.reason ?? '').includes('不抢占'), itA8?.reason)
      const itB8 = pW8.items.find((i) => i.title === '信道利用率')
      eq('18-25 同名节点认领库节点', itB8?.knowledge_id, util.knowledge_id)

      // ⑧b 增量比对 force：同一场景，但正文逐字比对确认同义后放行预留护栏。
      //     带 force 的 same 应该认领库节点（不再因为新树另有同名而谁都不认领）。
      const pW8f = mW.plan(
        rootW.knowledge_id,
        [
          { uid: 'c8f', title: '利用率分析与停等', content: '分析正文' },
          { title: '信道利用率', content: '利用率正文' },
        ],
        {
          reportMissing: false,
          semantic: new Map([
            ['c8f', { relation: 'same', target_ids: [util.knowledge_id], reason: '正文比对确认同义', force: true }],
          ]),
        },
      )
      const itA8f = pW8f.items.find((i) => i.title === '利用率分析与停等')
      eq('18-25a force 放行同名正主预留（认领）', itA8f?.knowledge_id, util.knowledge_id)
      check('18-25b 理由写明放行', (itA8f?.reason ?? '').includes('放行同名正主预留'), itA8f?.reason)

      // ⑨ 粒度对齐（第 3 章 v4 第一次落库踩到的坑）：
      //    节容器认领了库里一个**不同名的叶子**，子树被整棵塞进那个叶子里，
      //    长出「汉明距离与检错纠错能力 / 纠错编码 / 差错编码基本原理」这种层级。
      const pW9 = mW.plan(
        rootW.knowledge_id,
        [
          {
            uid: 'c9',
            title: '差错检测机制',
            content: '本节讲差错检测与纠正。',
            children: [{ title: '纠错编码原理', content: '纠错正文' }],
          },
        ],
        {
          reportMissing: false,
          semantic: new Map([
            ['c9', { relation: 'same', target_ids: [hamming.knowledge_id], reason: '都在讲差错控制' }],
          ]),
        },
      )
      const itC9 = pW9.items.find((i) => i.title === '差错检测机制')
      eq('18-26 容器不认领不同名的叶子（自己新建）', itC9?.action, 'create')
      check('18-27 理由写明「粒度不符」', (itC9?.reason ?? '').includes('粒度不符'), itC9?.reason)
      const itE9 = pW9.items.find((i) => i.title === '纠错编码原理')
      eq('18-28 子节点跟着新建的容器走，不挂进那个叶子里', String(itE9?.parent_id).startsWith('__new__'), true)

      // ⑩ part_of 侧的同一毛病：自带一棵子树的新节，被判成库里某容器的一部分
      //    （实测「共享式以太网」被塞进「以太网交换机」、「可靠传输机制」被塞进「滑动窗口协议」）
      const swW = sW.create({ title: '滑动窗口协议', content: '滑动窗口正文', parent_id: rootW.knowledge_id })
      // 目标必须是**容器**才算「把一节塞进别人的容器里」；叶子做 part_of 目标是正当的细化
      sW.create({ title: '窗口大小', content: '窗口正文', parent_id: swW.knowledge_id })
      const pW10 = mW.plan(
        rootW.knowledge_id,
        [
          {
            uid: 'c10',
            title: '可靠传输机制',
            content: '本节讲可靠传输的几种机制。',
            children: [{ title: '停等协议', content: '停等正文' }],
          },
        ],
        {
          reportMissing: false,
          semantic: new Map([
            ['c10', { relation: 'part_of', target_ids: [swW.knowledge_id], reason: '属于滑动窗口' }],
          ]),
        },
      )
      const itC10 = pW10.items.find((i) => i.title === '可靠传输机制')
      eq('18-29 自带子节点的新节不塞进库里容器（挂回原父）', itC10?.parent_id, rootW.knowledge_id)
      check('18-30 理由写明粒度不符', (itC10?.reason ?? '').includes('粒度不符'), itC10?.reason)

      // ⑪ 默认「合并进现有树」：认领到的库节点**不搬家**，只并正文。
      //    材料把「汉明距离」放在「差错控制」下，但库里它在「差错检测与纠正」下——
      //    默认不挪（否则 `典型差错编码方法/奇偶校验码` 会被搬进 `纠错编码` 那种事就发生了）。
      const pW11 = mW.plan(
        rootW.knowledge_id,
        [
          {
            title: '差错控制',
            content: '差错控制导读。',
            children: [{ title: '汉明距离与检错纠错能力', content: '汉明距离正文' }],
          },
        ],
        { reportMissing: false },
      )
      const itHam11 = pW11.items.find((i) => i.title === '汉明距离与检错纠错能力')
      eq('18-31 默认也认领（不重复建）', itHam11?.knowledge_id, hamming.knowledge_id)
      eq('18-32 默认不写 moved_from（库里的位置不动）', itHam11?.moved_from, undefined)
    } finally {
      closeDatabase()
      try {
        rmSync(dirW, { recursive: true, force: true })
      } catch {
        /* Windows 上 sqlite 句柄可能还没释放，忽略 */
      }
    }
  }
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
