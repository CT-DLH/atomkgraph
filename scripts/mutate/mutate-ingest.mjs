// 变异测试：验证 test-ingest.ts 的断言真的会红（R37 切分改造后新增）。
//
// 每个变异都是「故意写错一处实现」，跑测试，期望失败；然后**立即还原**。
// 覆盖这次改造最容易悄悄写坏的地方：
//   分块参数、页标记剥离、页码记录、label 语义、题干保真校验的阈值与调用点。

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const SEGMENT = 'packages/core/src/ingest/segment.ts'
const EXTRACT = 'packages/core/src/ingest/extract.ts'
const APPLY = 'packages/core/src/ingest/apply.ts'
const DEDUPE = 'packages/core/src/ingest/dedupe.ts'
const QNORM = 'packages/core/src/question-normalize.ts'
const QREPO = 'packages/core/src/repositories/question-repo.ts'
const CONN = 'packages/core/src/db/connection.ts'
const TXTQ = 'packages/core/src/ingest/text-layer-quality.ts'
const RETRY = 'packages/core/src/llm/retry.ts'
const SEG = 'packages/core/src/ingest/segment.ts'
const LINK = 'packages/core/src/ingest/link.ts'

/** R39：语义查重的变异。核心是「四态里的每一态都要真的生效」+「降级不能变成丢题」 */
const CASES_R39 = [
  {
    // 骨架不抹数字 → 改一个系数就被当成另一道题（召回直接漏掉最该捞的变式）
    name: 'M18 骨架不抹数字',
    file: QNORM,
    from: "    .replace(/\\d+(?:\\.\\d+)?/g, '§') // 小数整体替换，否则 1.5 会变成 §.§",
    to: '    // MUTANT: 不抹数字',
    expect: '7-1',
  },
  {
    // 只做骨架等值召回 → 同一大题的 (1)/(2) 两问骨架尾部不同，sub_question 永远召不回来
    name: 'M19 骨架只做等值召回',
    file: DEDUPE,
    from: "  if (prefix) push(prefixStmt.all(`${escapeLike(prefix)}%`, limit) as Row[], 0.9)",
    to: '  // MUTANT: 不补前缀召回',
    expect: '8-4',
  },
  {
    // `\limits` 用 `\b` 收尾剥不掉（`s` 与 `_` 之间不是词边界）→ `\iint\limits_D` 与 `\iint_D` 分叉
    name: 'M27 \\limits 用 \\b 收尾',
    file: QNORM,
    from: "      .replace(/\\\\(?:left|right|displaystyle|limits|nolimits)(?![A-Za-z])/g, '')",
    to: "      .replace(/\\\\(?:left|right|displaystyle|limits|nolimits)\\b/g, '') // MUTANT",
    expect: '7-6',
  },
  {
    // 不删花括号 → `x^{2}` 与 `x^2` 骨架分叉（两次 OCR 各写一种）
    name: 'M28 不删花括号',
    file: QNORM,
    from: "      .replace(/[{}]/g, '')",
    to: '      // MUTANT: 不删花括号',
    expect: '7-7',
  },
  {
    // 花括号放到数字替换之后 → `\frac{1}{2}` 变 `\frac§§` 而 `\frac12` 变 `\frac§`
    name: 'M29 花括号归一放在数字替换之后',
    file: QNORM,
    from: "      .replace(/[{}]/g, '')\n      .replace(/\\d+(?:\\.\\d+)?/g, '§') // 小数整体替换，否则 1.5 会变成 §.§",
    to: "      .replace(/\\d+(?:\\.\\d+)?/g, '§')\n      .replace(/[{}]/g, '') // MUTANT: 顺序反了",
    expect: '7-7',
  },
  {
    // 没传 cfg 就不判定 → CLI 少传一个参数，整批「判定 0 次 / 将新建 11 题」，看起来像库里没重复
    name: 'M26 没传 cfg 就跳过判定',
    file: DEDUPE,
    from: '    if (!useLLM) {',
    to: '    if (!useLLM || !opts.cfg) { // MUTANT',
    expect: '8-3b',
  },
  {
    // 等值分支退回成 LIKE ESCAPE → 题干里的 `\int` 被读成「转义 i」，带反斜杠的题永远等值不上
    name: 'M25 等值分支写成 LIKE',
    file: DEDUPE,
    from: '      WHERE deleted_at IS NULL AND content_skeleton = ?',
    to: "      WHERE deleted_at IS NULL AND content_skeleton LIKE ? ESCAPE '\\\\' -- MUTANT",
    expect: '8-2',
  },
  {
    // 不校验 target_id 是否在候选内 → 模型编一个 id 就把新题挂到不存在的题上
    name: 'M20 不校验 target_id',
    file: DEDUPE,
    from: '  if (!candidates.some((c) => c.question_id === targetId)) {',
    to: '  if (!candidates.some(() => true)) { // MUTANT',
    expect: '8-5',
  },
  {
    // 放行只有一个小问的 merged → 把「一道题」合并成「一问」，等于删掉一问
    name: 'M21 merged 放行单小问',
    file: DEDUPE,
    from: '  if (!Array.isArray(o.sub_questions) || o.sub_questions.length < 2) return false',
    to: '  if (!Array.isArray(o.sub_questions)) return false // MUTANT',
    expect: '8-7',
  },
  {
    // 迁移只看「骨架为空」→ 改规则后老库非空值不重算，库里一半新一半旧，召回静默漏题
    name: 'M30 迁移忽略骨架规则版本',
    file: CONN,
    from: '  const ruleChanged = stored !== String(SKELETON_RULE_VERSION)',
    to: '  const ruleChanged = false // MUTANT',
    expect: '10-1',
  },
  {
    // 反过来：每次开库都全量重算 → 十万题的库每次启动扫全表
    name: 'M31 每次开库都重算骨架',
    file: CONN,
    from: '  const ruleChanged = stored !== String(SKELETON_RULE_VERSION)',
    to: '  const ruleChanged = true // MUTANT',
    expect: '10-3',
  },
  {
    // 落库不看 duplicate → 判了重复还是照建，库里留下两道一模一样的题
    name: 'M22 落库忽略 duplicate',
    file: APPLY,
    from: "        if (decision?.verdict === 'duplicate') {",
    to: "        if (decision?.verdict === 'distinct') { // MUTANT",
    expect: '9-1',
  },
  {
    // variant 不记 variant_of → 变式成组浏览失效，只能靠题干猜它从哪来
    name: 'M23 不写 variant_of',
    file: APPLY,
    from: "          ...(decision?.verdict === 'variant' ? { variant_of: decision.target_id } : {}),",
    to: '          // MUTANT: 不记 variant_of',
    expect: '9-2',
  },
  {
    // 新题不写骨架 → 下一轮导入同样召回不到它，查重逐轮退化
    name: 'M24 新建题目不写骨架',
    file: QREPO,
    from: '      content_skeleton: questionSkeleton(norm.content),',
    to: '      content_skeleton: \'\', // MUTANT',
    expect: '9-5',
  },
]

/** R40：题目挂知识点的变异。核心是「编号必须回到真实节点」「父子不重复挂」「手工边不可覆盖」 */
const CASES_R40 = [
  {
    // 编号不查表直接当 id 用 → 库里写出 kn 无关的 'K4'，外键拦不住（question_knowledge 没有对 knowledge 的强校验？有）
    // 关键是断言 11-5 直接红：拿到的 knowledge_id 是别名而不是真实节点
    name: 'M32 未知别名不丢弃（当成真节点写入）',
    file: LINK,
    from: '    const node = alias ? tree.byAlias.get(alias) : undefined',
    to:
      '    const node = alias\n' +
      "      ? (tree.byAlias.get(alias) ?? ({ id: alias, title: alias, parent: null, depth: 0, alias } as KNode))\n" +
      '      : undefined // MUTANT',
    expect: '11-6',
  },
  {
    // 不丢祖先 → 同一分支挂两条边，掌握度把同一份能力算两遍
    name: 'M33 父子同时挂（不丢祖先）',
    file: LINK,
    from: '    const hasDescendant = parsed.some((o) => o.node.id !== p.node.id && isAncestor(tree, p.node.id, o.node.id))',
    to: '    const hasDescendant = false // MUTANT',
    expect: '11-7',
  },
  {
    // 不判把握下限 → 模型随口给的 0.2 也照挂
    name: 'M34 不判把握下限',
    file: LINK,
    from: '    if (confidence < opts.minConfidence) {',
    to: '    if (confidence < -1) { // MUTANT',
    expect: '11-8',
  },
  {
    // 批量按 0 基取下标 → 答案整体串到上一题（看起来一切正常，最阴的一种）
    name: 'M35 批量下标 0 基',
    file: LINK,
    from: '      const raw = byQ.get(k + 1) ?? byQ.get(k)',
    to: '      const raw = byQ.get(k) // MUTANT',
    expect: '11-9',
  },
  {
    // 落库不带把握 → 库里所有 AI 边都是 1.0，分不出「很确定」和「瞎猜」
    name: 'M36 落库不带把握',
    file: LINK,
    from: '      if (repo.addKnowledgeLink(qid, p.knowledge_id, source, p.confidence)) n++',
    to: '      if (repo.addKnowledgeLink(qid, p.knowledge_id, source)) n++ // MUTANT',
    expect: '11-11',
  },
  {
    // 重挂删全部边 → 手工边被机器抹掉（人的判断丢了，而且没法恢复）
    name: 'M37 重挂连手工边一起删',
    file: LINK,
    from: '    if (opts.overwrite) repo.clearKnowledgeLinks(qid, source)',
    to: '    if (opts.overwrite) repo.clearKnowledgeLinks(qid) // MUTANT',
    expect: '11-12',
  },
  {
    // 已有挂载不跳过 → 每跑一次就往同一题上叠一批 AI 边
    name: 'M38 已有挂载仍重挂',
    file: LINK,
    from: '    if (q.question_id && !opts.overwrite && repo.liveKnowledgeIds(q.question_id).length > 0) {',
    to: '    if (false) { // MUTANT',
    expect: '11-13',
  },
  {
    // 树超预算不报错 → 静默只喂前面一段，后面的节点永远选不到
    name: 'M39 树超预算不报错',
    file: LINK,
    from: '  if (text.length > maxChars) {',
    to: '  if (false) { // MUTANT',
    expect: '11-2',
  },
  {
    // scope 不含自己 → 模型看不到「这是哪一章下面的概念」，路径也缺头
    name: 'M40 scope 不含根节点',
    file: LINK,
    from: '    if (scopeRow) {',
    to: '    if (false) { // MUTANT',
    expect: '11-3',
  },
  {
    // 调用失败不计数 → 「挂载 0 条」看起来像「这些题没有知识点」
    name: 'M41 调用失败不计数',
    file: LINK,
    from: '    if (errMsg) {',
    to: '    if (errMsg && false) { // MUTANT',
    expect: '11-10',
  },
  {
    // 空树不报错 → 整批「挂载 0 条」，看不出是知识库没建
    name: 'M42 空知识树不报错',
    file: LINK,
    from: '  if (nodes.length === 0) throw new LinkError',
    to: '  if (nodes.length < 0) throw new LinkError // MUTANT',
    expect: '11-15',
  },
  {
    // 没落库的题静默跳过 → 计数为 0，账不平也没人发现
    name: 'M43 未落库不计数',
    file: LINK,
    // 用 \n 转义而不是真换行：这里写的是 JS 源码字符串，真换行会把字符串截断（SyntaxError）
    from: '    if (!qid) {\n      missing++\n      continue\n    }',
    to: '    if (!qid) {\n      continue\n    } // MUTANT',
    expect: '11-14',
  },
  {
    // 新列不迁移 → 老库打开后查 confidence 直接抛，整个 server 起不来
    name: 'M44 不迁移关联表 confidence 列',
    file: CONN,
    from: "  addColumn('question_knowledge', 'confidence', 'REAL NOT NULL DEFAULT 1.0')",
    to: '  // MUTANT: 不迁移',
    expect: '12-1',
  },
]

/** R41：文本层体检与自动选路的变异。核心是「判据没被绕过」和「推荐不推翻用户的选择」 */
const CASES_R41 = [
  {
    // 控制字符门槛放宽 → 真题库里 1.5–5.4% 的乱码页全部漏判，接着拿乱码去抽题
    name: 'M45 控制字符门槛过宽',
    file: TXTQ,
    from: '  if (ctrlRatio >= MOJIBAKE_CTRL_RATIO || replacementRatio > 0) {',
    to: '  if (ctrlRatio >= 0.5 || replacementRatio > 0) { // MUTANT',
    expect: '13-2',
  },
  {
    // 第二条判据被删 → 没有控制字符的乱码页（题库里占多数）漏网
    name: 'M46 只看控制字符',
    file: TXTQ,
    from: '  if (hanRatio < MOJIBAKE_HAN_RATIO && weirdRatio >= MOJIBAKE_WEIRD_RATIO) {',
    to: '  if (false) { // MUTANT',
    expect: '13-3',
  },
  {
    // 样本长度下限取消 → 只有页码的短页被判乱码，整份文档被迫走视觉
    name: 'M47 短文本也参与乱码判定',
    file: TXTQ,
    from: '  if (n === 0 || n < MIN_DIAGNOSE_CHARS) {',
    to: '  if (false) { // MUTANT',
    expect: '13-5',
  },
  {
    // 文档级只看第一页 → 后面几页乱码照样判可用，模型拿到半份乱码
    name: 'M48 文档级只看第一页',
    file: TXTQ,
    from: '  const mojibake = diags.filter((d) => d.verdict === \'mojibake\')',
    to: '  const mojibake = diags.filter((d) => d.verdict === \'mojibake\' && d.page === diags[0]?.page) // MUTANT',
    expect: '13-6',
  },
  {
    // 乱码也走本地 OCR → 解析出的字符依然是乱码，白跑一轮还产 0 题
    name: 'M49 乱码推荐本地 OCR',
    file: TXTQ,
    from: "      engine: opts.pinnedEngine ?? 'vision',",
    to: "      engine: opts.pinnedEngine ?? 'rapidocr', // MUTANT",
    expect: '13-8',
  },
  {
    // 不区分考题/材料 → 考题走了 rapidocr，上下标必错
    name: 'M50 考题与材料同路',
    file: TXTQ,
    from: "      engine: opts.pinnedEngine ?? (kind === 'paper' ? 'vision' : 'rapidocr'),",
    to: "      engine: opts.pinnedEngine ?? 'rapidocr', // MUTANT",
    expect: '13-9',
  },
  {
    // 忽略用户显式指定的引擎 → 命令行写了什么都被静默改写
    name: 'M51 推荐覆盖显式指定的引擎',
    file: TXTQ,
    from: "      engine: opts.pinnedEngine ?? 'vision',",
    to: "      engine: 'vision', // MUTANT",
    expect: '13-10',
  },
  {
    // 阈值永不满足 → 坏 OCR 文本层那类 PDF 带着猜出来的公式落库
    name: 'M52 升级阈值永不满足',
    file: TXTQ,
    from: '  if (pending > 0 && ratio >= threshold) {',
    to: '  if (pending > 0 && ratio >= 1.1) { // MUTANT',
    expect: '13-12',
  },
  {
    // 只有一道题也整份重跑 → 成本翻倍且没意义
    name: 'M53 样本不足也升级',
    file: TXTQ,
    from: '  const minQuestions = opts.minQuestions ?? 2',
    to: '  const minQuestions = opts.minQuestions ?? 0 // MUTANT',
    expect: '13-13',
  },
  {
    // 退回旧逻辑「全部页都薄才算扫描件」→ 一页标题就能把扫描卷救成 usable，接着用本地 OCR 读公式
    name: 'M61 文档级退回「全薄才算」',
    file: TXTQ,
    from: '  if (diags.length > 0 && thin / diags.length >= SPARSE_PAGE_RATIO) {',
    to: '  if (diags.length > 0 && diags.every((d) => d.verdict === \'too_sparse\')) { // MUTANT',
    expect: '13-15',
  },
  {
    // 比例门槛本身被抬到「几乎不可能达到」→ 扫描卷照样被判可读
    name: 'M61b 文档级比例门槛形同虚设',
    file: TXTQ,
    from: 'export const SPARSE_PAGE_RATIO = 0.5',
    to: 'export const SPARSE_PAGE_RATIO = 1.01 // MUTANT',
    expect: '13-15',
  },
  {
    // 边界从「过半即算」改成「过半还不算」→ 恰好一半页无文本层的扫描卷被放过
    name: 'M62 比例比较漏掉等号',
    file: TXTQ,
    from: '  if (diags.length > 0 && thin / diags.length >= SPARSE_PAGE_RATIO) {',
    to: '  if (diags.length > 0 && thin / diags.length > SPARSE_PAGE_RATIO) { // MUTANT',
    expect: '13-15',
  },
  {
    // 门槛压到 0.2 → 一份正常卷子因为有 1 页只有页眉，整份被拖去走 30 秒一页的视觉
    name: 'M63 文档级比例门槛过窄',
    file: TXTQ,
    from: 'export const SPARSE_PAGE_RATIO = 0.5',
    to: 'export const SPARSE_PAGE_RATIO = 0.2 // MUTANT',
    expect: '13-17',
  },
  {
    // 上游会整段断几分钟，抖动重试次数不够 → 前面几分钟的视觉 OCR 白跑
    name: 'M64 网络抖动重试次数不足',
    file: RETRY,
    from: 'export const RETRY_ATTEMPTS = { network: 5, server: 4, timeout: 2 } as const',
    to: "export const RETRY_ATTEMPTS = { network: 3, server: 4, timeout: 2 } as const // MUTANT",
    expect: '14-5',
  },
  {
    // 间隔不翻倍 → 4 次重试只等 12 秒，抖一下就全失败
    name: 'M65 退避不翻倍',
    file: RETRY,
    from: '      const delayMs = (opts.baseDelayMs ?? RETRY_BASE_MS[kind]) * 2 ** (attempt - 1)',
    to: '      const delayMs = opts.baseDelayMs ?? RETRY_BASE_MS[kind] // MUTANT',
    expect: '14-6',
  },
  {
    // 基数压到 300ms → 总共只等 4.5 秒，等于没等
    name: 'M66 网络退避基数过小',
    file: RETRY,
    from: 'export const RETRY_BASE_MS = { network: 3000, server: 2000, timeout: 1000 } as const',
    to: 'export const RETRY_BASE_MS = { network: 300, server: 2000, timeout: 1000 } as const // MUTANT',
    expect: '14-7',
  },
  {
    // 末块没有页标记时回落到 p1 → 7 页卷子的末尾被标成 p1-1，溯源直接废掉
    name: 'M54 页码归因回落 p1',
    file: SEG,
    from: '    const { from, to } = pageRangeOf(raw, carryPage)',
    to: '    const { from, to } = pageRangeOf(raw, 1) // MUTANT',
    expect: '2-11',
  },
  {
    // 不合并碎片 → 水印/页脚碎片单独发一次模型调用
    name: 'M55 碎片块不合并',
    file: SEG,
    from: '    if (prev && text.length < MIN_PAPER_SEGMENT_CHARS && prev.text.length + text.length <= PAPER_CHUNK.max) {',
    to: '    if (false) { // MUTANT',
    expect: '2-12',
  },
  {
    // 合并不管上限 → 上一块被撑到 3510 字，超过 max 又没标记 oversize
    name: 'M56 合并忽略 max 上限',
    file: SEG,
    from: '    if (prev && text.length < MIN_PAPER_SEGMENT_CHARS && prev.text.length + text.length <= PAPER_CHUNK.max) {',
    to: '    if (prev && text.length < MIN_PAPER_SEGMENT_CHARS) { // MUTANT',
    expect: '2-13',
  },
  {
    // 网络抖一下就放弃 → 前面几分钟的视觉 OCR 白跑
    name: 'M57 网络失败不重试',
    file: RETRY,
    from: '      const max = opts.attempts ?? RETRY_ATTEMPTS[kind]',
    to: '      const max = opts.attempts ?? 1 // MUTANT',
    expect: '14-1',
  },
  {
    // 带状态码的 4xx 也重试 → 404（模型不存在）被拖成三次重试，本该立刻报「换模型」
    name: 'M58 有状态码的 4xx 也重试',
    file: RETRY,
    from: "    if (typeof status === 'number') return null",
    to: "    if (typeof status === 'number') return 'network' // MUTANT",
    expect: '14-2',
  },
  {
    // 超时按 3 次 → 单块卡到 9 分钟，一份卷子跑不完
    name: 'M59 超时也重试两次',
    file: RETRY,
    from: '      const max = opts.attempts ?? RETRY_ATTEMPTS[kind]',
    to: '      const max = opts.attempts ?? 3 // MUTANT',
    expect: '14-3',
  },
  {
    // 4xx 算瞬时 → 404（模型不存在）被重试，本该立刻报「换模型」
    name: 'M60 4xx 也算瞬时',
    file: RETRY,
    from: 'const TRANSIENT_HTTP = /^5\\d\\d$|^429$/',
    to: 'const TRANSIENT_HTTP = /^\\d\\d\\d$/ // MUTANT',
    expect: '14-4',
  },
]


/** @type {Array<{name:string,file:string,from:string,to:string,expect:string}>} */
const PARSE = 'packages/core/src/ingest/parse.ts'

/** R38：视觉解析与跨块去重的变异（其余 CASES 继续管切分 / 抽取 / 落库） */
const CASES_R38 = [
  {
    // force 只挑「有图」的页 → 文本层乱码但有文字的卷子一页都不转，静默给出「转写 0 页」
    name: 'M11 视觉 force 只挑无文本层的页',
    file: PARSE,
    from: "      ? pages.map((p) => p.page)\n      : pages.filter((p) => p.source === 'vision' || p.source === 'empty').map((p) => p.page)",
    to: "      ? [] as number[]\n      : pages.filter((p) => p.source === 'vision').map((p) => p.page) // MUTANT",
    expect: '6-2',
  },
  {
    // 换引擎仍读旧缓存 → 「装了视觉，公式还是烂的」
    name: 'M12 缓存不校验引擎',
    file: PARSE,
    from: "  if (doc.ocr && ocrEngineKind(doc.ocr.engine) !== (opts.ocrEngine ?? 'rapidocr')) return false",
    to: '  // MUTANT: 不校验引擎',
    expect: '6-5',
  },
  {
    // 引擎标识恒判成 rapidocr → 缓存隔离与 warning 文案全错
    name: 'M13 引擎标识恒判 rapidocr',
    file: PARSE,
    from: "  return engine.startsWith('vision:') ? 'vision' : 'rapidocr'",
    to: "  return 'rapidocr' // MUTANT",
    expect: '6-1',
  },
  {
    // 视觉不可用但 requireOcr 也不抛 → 整份卷子静默降级成「0 题」
    name: 'M14 requireOcr 被忽略',
    file: PARSE,
    from: "    if (opts.requireOcr) throw new ParseError(`视觉解析不可用：${msg}`, 'OCR_UNAVAILABLE')",
    to: '    // MUTANT: 不抛',
    expect: '6-7',
  },
  {
    // 不去重 → 边界题重复入库（实测一份卷子 11 题变 13 题，其中一道还是残片）
    name: 'M15 跨块不去重',
    file: EXTRACT,
    from: '  const deduped = dedupeAcrossBlocks(questions, issues)',
    to: '  const deduped = { questions, issues, removed: 0 } // MUTANT',
    expect: '6-13',
  },
  {
    // 不归一化标点 → 全角/半角混用被当成两道题（实测把 11 题变成 12 题）
    name: 'M17 前缀键不归一化标点',
    file: EXTRACT,
    from: "    .replace(/[，,。.、;；:：!！?？()（）[\\]【】\"'“”‘’…—]/g, '')",
    to: "    // MUTANT: 不归一化标点",
    expect: '6-14',
  },
  {
    // 去重时保留先出现的（残片），而不是更长的 → 题库里留下被截断的题
    name: 'M16 去重保留残片',
    file: EXTRACT,
    from: '    if (q.content.length > hit.q.content.length) {',
    to: '    if (false) { // MUTANT',
    expect: '6-10',
  },
]

const CASES = [
  {
    // 块上限调到 10 万字 → 整份只切 1 块，「长文档切成多块」直接不成立
    name: 'M1 分块上限调到 10 万字（等于不切）',
    file: SEGMENT,
    from: 'const PAPER_CHUNK = { target: 2600, max: 3500, overlap: 300 } as const',
    to: 'const PAPER_CHUNK = { target: 2600, max: 100000, overlap: 300 } as const',
    expect: '2-6',
  },
  {
    // 不剥 `<!-- page N -->` → 题干里出现 HTML 注释，抽题时会被当成正文
    name: 'M2 不剥页标记',
    file: SEGMENT,
    from: "const text = raw.replace(PAGE_MARK_GLOBAL_RE, '').replace(/\\n{3,}/g, '\\n\\n').trim()",
    to: "const text = raw.replace(/\\n{3,}/g, '\\n\\n').trim() // MUTANT",
    expect: '2-3',
  },
  {
    // 页码恒为 1 → 落库后所有题都标「p1」，溯源失效
    name: 'M3 页码恒返回 p1',
    file: SEGMENT,
    from: '  return from ? { from, to } : { from: fallback, to: fallback }',
    to: '  return { from: fallback, to: fallback } // MUTANT',
    expect: '2-4',
  },
  {
    // label 退回成纯数字 → 前端/issue 里分不清「第 3 题」和「第 3 块」
    name: 'M4 label 退化成纯数字',
    file: SEGMENT,
    from: '      label: `块${segs.length + 1}`,',
    to: '      label: String(segs.length + 1), // MUTANT',
    expect: '2-2',
  },
  {
    // 保真阈值降到 0（恒真）→ 改写题干不再被拦
    name: 'M5 保真阈值改成 0（恒真）',
    file: EXTRACT,
    from: '  return total > 0 && hit / total >= 0.6',
    to: '  return total > 0 && hit / total >= 0 // MUTANT',
    expect: '3-10',
  },
  {
    // 主循环干脆不调用保真校验 → needs_review / content_drift / stats.drifted 全没了
    name: 'M6 主循环跳过保真校验',
    file: EXTRACT,
    from: '      const faithful = isFaithfulContent(q.content, text)',
    to: '      const faithful = true // MUTANT',
    expect: '3-13',
  },
  {
    // 采信模型自填的 source_detail → 11 道题全变成「第 1 题（p1）」
    name: 'M7 采信模型自填的 source_detail',
    file: EXTRACT,
    from: '      q.source_detail = `${block} #${idx + 1}（${pageTag}）`',
    to: '      // MUTANT: 不覆盖 source_detail',
    expect: '3-17',
  },
  {
    // 把模型抽的题标成手工录入 → 前端再也分不清哪些题是 AI 来的
    name: 'M8 落库把 AI 抽题标成 manual',
    file: APPLY,
    from: "          source: 'ai',",
    to: "          source: 'manual', // MUTANT",
    expect: '4-10',
  },
  {
    // 丢掉 needs_review → 「公式不确定 / 题干被改写」的题在库里和确定题长得一样
    name: 'M9 落库丢掉 needs_review',
    file: APPLY,
    from: "          review_status: q.needs_review ? 'pending' : 'default',",
    to: "          review_status: 'default', // MUTANT",
    expect: '4-11',
  },
  {
    // 批次号不带文件 hash → 同一份 PDF 导入两次拦不住（题干指纹对不稳定输出无效）
    name: 'M10 批次号丢掉文件 hash',
    file: APPLY,
    from: '  const batchId = opts.batchId ?? makeBatchId(opts.sourceHash)',
    to: '  const batchId = opts.batchId ?? makeBatchId() // MUTANT',
    expect: '4-13',
  },
]

/** 当前正在被变异的文件（被打断时用来还原） */
let current = null
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (current) {
      try {
        writeFileSync(current.file, current.orig)
        console.log(`\n[${sig}] 已还原 ${current.file}，退出`)
      } catch {
        console.log(`\n[${sig}] 还原 ${current.file} 失败！手工 git checkout 一下`)
      }
    }
    process.exit(130)
  })
}

/**
 * 默认跑 `test-ingest.ts`。断言落在别的套件里时（如容器导读那几条在
 * `test-knowledge-merge.ts`），条目上写 `test:` 指定——全跑一遍等于让每条变异多等一整轮。
 */
function runTest(file = 'scripts/test-ingest.ts') {
  try {
    const out = execFileSync('node', ['node_modules/tsx/dist/cli.mjs', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

/** R42：统一录入（习题/答案确定性切分 + JSON 换行修复）。每条都对应一次真机踩坑。 */
const CASES_R42 = [
  {
    // `\n` 一律加倍 → 知识点正文的换行全变成字面 `\n`，整篇渲染成一行（2026-10-28 实测 8 个节点全中）
    name: 'M60 \\n 一律加倍（换行被吃掉）',
    file: 'packages/core/src/llm/json-repair.ts',
    from: "      if (n === 'n' && !LATEX_N_COMMAND.test(s.slice(i + 2, i + 12))) {",
    to: '      if (false) { // MUTANT',
    expect: '1-9',
  },
  {
    // `\n` 一律当换行 → \nabla / \nu 被 JSON 解析成真换行，公式断成两半
    name: 'M61 \\n 一律当换行（公式被截断）',
    file: 'packages/core/src/llm/json-repair.ts',
    from:
      '  /^(?:eq|abla|ewline|ot|onumber|olimits|u(?![a-z])|leq|less|mid|parallel|shortmid|subseteq|supseteq|vdash)/',
    to: '  /^(?:ZZZ)/ // MUTANT',
    expect: '1-10',
  },
  {
    // 只认带序号的「一、单项选择题」→ 1.2.4 整节退化成隐式简答组，17 道单选全不能判分
    name: 'M62 不认无序号的分组标题',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '  /^\\s*((?:单项|多项|不定项)?选择题|判断题|填空题|简答题|综合应用题|分析题|计算题|应用题|论述题)\\s*$/',
    to: '  /^(?:否定项)\\s*$/ // MUTANT',
    expect: '15-1',
  },
  {
    // 题号分隔符不认「。」→ 1.2.4 的 01。04。切不出来，题数从 38 掉到 36
    name: 'M63 题号不认「。」分隔符',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: 'const QUESTION_NO_RE = /^\\s*(\\d{1,2})\\s*[.．、。]\\s*(?!\\d)(.*)$/',
    to: 'const QUESTION_NO_RE = /^\\s*(\\d{1,2})\\s*[.．、]\\s*(?!\\d)(.*)$/',
    expect: '15-3',
  },
  {
    // 小数保护失效 → 「3.5s 之后到达」被当成第 3 题（答案册里满篇都是这种续行）
    name: 'M64 题号不排除小数续行',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: 'const QUESTION_NO_RE = /^\\s*(\\d{1,2})\\s*[.．、。]\\s*(?!\\d)(.*)$/',
    to: 'const QUESTION_NO_RE = /^\\s*(\\d{1,2})\\s*[.．、。]\\s*(.*)$/',
    expect: '15-6',
  },
  {
    // 不判题号递增 → 正文里的「9. 」被当成第 9 题
    name: 'M65 题号不判递增',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '      if (no >= expected && no <= expected + maxSkip) {',
    to: '      if (true) { // MUTANT',
    expect: '15-6',
  },
  {
    // 不剥页眉 → 页码行混进题干，查重永远对不上（同一题每次导入文本都不同）
    name: 'M66 不剥页眉',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '  return isRunningHeaderLine(line) || isPageNumberLine(line)',
    to: '  return false // MUTANT',
    expect: '15-4',
  },
  {
    // 不按「第二个 A」断段 → 一题多空被当成四个选项，②③④ 的选项粘进 A
    name: 'M67 多空题不断段',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: "    if (m.letter === 'A') {\n      flush()\n      cur = [m]",
    to: "    if (m.letter === 'A') {\n      cur = [m]",
    expect: '15-7',
  },
  {
    // 配对键不带题型 → 两组题号都从 01 起，简答题 01 被单选题 01 的答案覆盖
    name: 'M68 答案配对不带题型',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: "  return `${kind === 'blank' ? 'short' : kind}#${Number(no)}`",
    to: '  return `#${Number(no)}` // MUTANT',
    expect: '15-10',
  },
  {
    // 答案只留字母、解析丢弃 → 学生看到答案看不到为什么
    name: 'M69 答案不拆解析',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: "  return { letters, rest: (m[2] ?? '').trim() }",
    to: "  return { letters, rest: '' } // MUTANT",
    expect: '15-9',
  },
  {
    // 没答案也标 original → 缺失被掩盖，人工复核队列里看不到
    name: 'M70 缺答案标成 original',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: "      let answerOrigin: 'original' | 'missing' = 'missing'",
    to: "      let answerOrigin: 'original' | 'missing' = 'original' // MUTANT",
    expect: '15-11',
  },
  {
    // 单个 A 标记也算一段选项 → 题干被截在 A 之前，半道题落库
    name: 'M71 单个选项标记也算一段',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '    if (cur && cur.length >= 2) runs.push(cur)',
    to: '    if (cur && cur.length >= 1) runs.push(cur) // MUTANT',
    expect: '15-12',
  },
  {
    // 切块重复的主题不合并 → 同一父节点下两条同名节点（实测 1.2.3 的 OSI 出现两次）
    name: 'M72 块间同名节点不合并',
    file: 'packages/core/src/ingest/extract-knowledge.ts',
    from: '    if (n.content.length > hit.content.length) hit.content = n.content',
    to: '    // MUTANT: 不取长正文',
    expect: '15-13',
  },
  {
    // 不认带标号的答案行（`① B、② D`）→ 整段讲解塞进 answer，analysis 空
    //   实测 1.2.4 第 23 题：answer 里有八行解析，用户点「查看答案」看到的是一篇文章
    name: 'M73 不认带标号的答案行',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '  if (LABELLED_ANSWER_LINE.test(head)) {',
    to: '  if (false) { // MUTANT',
    expect: '15-14',
  },
  {
    // 溯源标签不带题型 → 同一节两组题都从 01 起编号，两行顶着同一个 `第 01 题`
    name: 'M74 溯源标签不带题型',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '        source_detail: `${meta.source_detail} · ${g.title} 第 ${item.no} 题`,',
    to: '        source_detail: `${meta.source_detail} 第 ${item.no} 题`, // MUTANT',
    expect: '15-17',
  },
  {
    // 落库阶段顺手建边（回到「按文档结构挂到节」的老行为）→ 题全挂在容器上
    name: 'M75 落库阶段就建挂载边',
    file: 'packages/core/src/ingest/unified.ts',
    from: '      fallback_id: idByPath.get(full) ?? plan.parent_id,',
    to:
      "      fallback_id: ((): string => { const t = idByPath.get(full) ?? plan.parent_id; " +
      "new QuestionRepository(db).addKnowledgeLink(item.question_id as string, t, 'import', 1); return t })(), // MUTANT",
    expect: '16-3',
  },
  {
    // 挂载不限范围（把整库塞进提示词）→ 别的科目的知识点也进候选
    name: 'M76 挂载不限范围',
    file: 'packages/core/src/ingest/unified.ts',
    from: '    scopeId: scopeIdOf(plan, applied),',
    to: '    // MUTANT: 不限范围',
    expect: '16-5',
  },
  {
    // 挂载范围退回「挂载点」→ 书级容器下的别的章也进候选（实测第一章 7 题挂到别的章）
    name: 'M79 挂载范围用挂载点而不是本次章节',
    file: 'packages/core/src/ingest/unified.ts',
    from: '  return ids.length === 1 ? ids[0]! : plan.parent_id',
    to: '  return plan.parent_id // MUTANT',
    expect: '16-5b',
  },
  {
    // 兜底边不看「是不是已经有边」→ 同一份计划重跑一次就叠一条
    name: 'M77 兜底边不判已有挂载',
    file: 'packages/core/src/ingest/unified.ts',
    from: '    if (repo.liveKnowledgeIds(p.question_id).length > 0) continue',
    to: '    if (false) continue // MUTANT',
    expect: '16-10',
  },
  {
    // 掌握度落点退回「按创建时间取第一条」→ 结构化导入的粗边排在前面，永远记在节上
    // R61 后排序口径搬到 shared/question-order.ts 的 ownerSubquery()（视图与答题落点共用一段正文），
    // 不再写在 question-repo.ts 里——变异点跟着搬，否则「改了没反应」被误读成测试失效。
    name: 'M78 掌握度落点不看深度',
    file: 'packages/shared/src/question-order.ts',
    from: '  ORDER BY COALESCE(depth.d, 0) DESC, qk_o.create_time LIMIT 1)',
    to: '  ORDER BY qk_o.create_time /* MUTANT */ LIMIT 1)',
    expect: '16-8',
  },
  {
    // 中文硬换行也补空格 → 每道题都有「交换方 式是」这种裂缝
    name: 'M80 硬换行补空格',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: '  return aTail ? `${a} ${b}` : a + b',
    to: '  return `${a} ${b}` // MUTANT',
    expect: '17-1',
  },
  {
    // 空号括号当句末 → `传输层提供（④）\n的数据传送` 断成两行
    name: 'M81 空号括号当句末',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: '  if (/^[\\u2460-\\u2473\\d]{1,2}$/.test(inner)) return false // 空号 `（④）`',
    to: '  if (false) return false // MUTANT',
    expect: '17-4',
  },
  {
    // 不删尾部图注 → 题干末尾挂着 `10Mb/s100Mb/s R2 H2`
    name: 'M82 不删尾部图注',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: '  const tail = lines.slice(endLine + 1).map((l) => l.trim())',
    to: '  if (endLine >= -1) return input // MUTANT\n  const tail = lines.slice(endLine + 1).map((l) => l.trim())',
    expect: '17-5',
  },
  {
    // 不剥 Markdown → 视觉转录的 `**01.**` 一条题号都切不出来（整节 0 题）
    name: 'M83 不剥 Markdown 标记',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: "    .replace(/\\*\\*([^*\\n]+)\\*\\*/g, '$1')",
    to: '    // MUTANT',
    expect: '17-10',
  },
  {
    // 答案靠字符串直接比 → `CA` 与 `A、C` 判成不一致，多选全被标成待复核
    name: 'M84 答案不做字母归一',
    file: 'packages/core/src/ingest/solve-check.ts',
    from: '  return lettersOf(model) === lettersOf(off)',
    to: '  return model === off // MUTANT',
    expect: '18-3',
  },
  {
    // 简答题也硬判 → 每道解答题都被标成「答案不一致」
    name: 'M85 简答题也自动判',
    file: 'packages/core/src/ingest/solve-check.ts',
    from: "  if (type === 'short') return null",
    to: '  // MUTANT',
    expect: '18-5',
  },
  {
    // 空转写也覆盖 → 视觉失败的那页，题目全部变成空壳
    name: 'M86 空转写覆盖原文本',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    if (p.text.trim()) byPage.set(p.page, p.text)',
    to: '    byPage.set(p.page, p.text) // MUTANT',
    expect: '19-3',
  },
]

/** R44：结构化视觉转写（图文双通道 + 跨页告知）。 */
const CASES_R44 = [
  {
    // 不取 max，直接信模型自报的 unsure → 正文里躺着 3 个 ⟦?⟧ 却报告 0 处存疑，
    // 用户据此放行，等于把看不清的符号当正确内容入库
    name: 'M87 存疑数只信模型自报',
    file: 'packages/core/src/ingest/vision-ocr.ts',
    from: '    unsure: Math.max(counted, asCount(obj.unsure)),',
    to: '    unsure: asCount(obj.unsure), // MUTANT',
    expect: '20-8',
  },
  {
    // 布尔字段只认真布尔 → 模型写 `"continues_to_next": "true"` 被读成 false，跨页校验整体失效
    name: 'M88 布尔字段不认字符串',
    file: 'packages/core/src/ingest/vision-ocr.ts',
    from: "  if (typeof v === 'string') return /^(true|1|yes|是)$/i.test(v.trim())",
    to: '  // MUTANT',
    expect: '20-9',
  },
  {
    // text 为空也放行 → 视觉失败的那页变成「这页没内容」，半页题目静默消失
    name: 'M89 空正文不抛错',
    file: 'packages/core/src/ingest/vision-ocr.ts',
    from: "  if (!text.trim()) throw new Error('结构化转写里 text 为空')",
    to: '  // MUTANT',
    expect: '20-6',
  },
  {
    // 不走 repairJsonText → 模型加围栏/写散文时整页报废；写裸 LaTeX（`\frac`）时更要命
    name: 'M90 不做 JSON 机械修复',
    file: 'packages/core/src/ingest/vision-ocr.ts',
    from: '    obj = JSON.parse(repairJsonText(text0)) as Record<string, unknown>',
    to: '    obj = JSON.parse(text0) as Record<string, unknown> // MUTANT',
    expect: '20-5',
  },
  {
    // 报错不带原文片段 → 排查时看不出是超时、空返回还是模型写了散文
    name: 'M91 解析失败报错不带原文',
    file: 'packages/core/src/ingest/vision-ocr.ts',
    from: "    throw new Error(`结构化转写解析失败：${(e as Error).message}（前 120 字：${text0.slice(0, 120)}）`)",
    to: "    throw new Error(`结构化转写解析失败：${(e as Error).message}`) // MUTANT",
    expect: '20-7',
  },
  {
    // 不对撞「上一页未完 / 下一页新开头」→ 中间缺了一页也看不出来
    name: 'M92 不做缺页对撞',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    if (ta.continues_to_next && !tb.starts_mid_content) {',
    to: '    if (false) { // MUTANT',
    expect: '20-14',
  },
  {
    // 反方向同样要撞：页码错位 / 同一页被转两次，表现是「下一页说承接上文、上一页却说讲完了」
    name: 'M93 不做页码错位对撞',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    } else if (!ta.continues_to_next && tb.starts_mid_content) {',
    to: '    } else if (false) { // MUTANT',
    expect: '20-15',
  },
  {
    // 末页未完也报警 → 手动 `--vision-pages 22-25` 时满屏「第 26 页没转录」，全是噪音
    name: 'M94 手动挑页时也报末页未完',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '  const checkTail = opts.checkTail ?? true',
    to: '  const checkTail = true // MUTANT',
    expect: '20-39',
  },
  {
    // 不跳节首页 → 习题节末页「未完」+ 答案节首页「新开头」是常态，一章能报出十条假警报
    name: 'M95 不跳节首页',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    if (boundaries.has(b)) continue',
    to: '    // MUTANT',
    expect: '20-16',
  },
  {
    // 图/表清单被丢掉 → 「文字层没有的东西模型也白看了」，结构化输出只剩一半价值
    name: 'M96 丢弃 figures 字段',
    file: 'packages/core/src/ingest/vision-ocr.ts',
    from: '  const figures = Array.isArray(obj.figures)',
    to: '  const figures = false && Array.isArray(obj.figures) // MUTANT',
    expect: '20-2',
  },
  {
    // 文本层无条件发送 → --no-vision-native 形同虚设，坏文本层想绕都绕不开
    name: 'M97 文本层无条件发送',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    ...(withNative ? { nativeText: (page: number) => nativeOf.get(page) } : {}),',
    to: '    nativeText: (page: number) => nativeOf.get(page), // MUTANT',
    expect: '20-24',
  },
  {
    // 预算退回 4096 → 图文混排的页（正文 + 整节习题 + 图）必然被截断，
    // 表现为 finish_reason=length 且 content 为空，看起来像「这页没内容」
    name: 'M98 预算退回 4096',
    file: 'packages/core/src/ingest/vision-ocr.ts',
    from: "export const DEFAULT_VISION_MAX_TOKENS = Number(process.env.AKG_VISION_MAX_TOKENS ?? 16384)",
    to: 'export const DEFAULT_VISION_MAX_TOKENS = 4096 // MUTANT',
    expect: '20-11',
  },
  {
    // 不自愈 → 第一章第 28 页那半句「网络层的 PDU 称为 IP 分组」永远进不了转录文本，
    // 而它就在第 29 页开头。只报不补等于把「告知」变成「记录一次遗憾」
    name: 'M99 末页未完不自动补页',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    if (manual || round >= MAX_TAIL_ROUNDS) break',
    to: '    if (manual || true) break // MUTANT',
    expect: '20-26',
  },
  {
    // 手动挑页也自愈 → --vision-pages 22-25 被悄悄扩成 22-27，用户划的边界失效
    name: 'M100 手动挑页也自动补页',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    if (manual || round >= MAX_TAIL_ROUNDS) break',
    to: '    if (round >= MAX_TAIL_ROUNDS) break // MUTANT',
    expect: '20-30',
  },
  {
    // 不限制轮数 → 每页都说"未完"时会一路补到书末，13 页变成 40 页
    name: 'M101 补页不设上限',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '  const MAX_TAIL_ROUNDS = 2',
    to: '  const MAX_TAIL_ROUNDS = 99 // MUTANT',
    expect: '20-26',
  },
  {
    // 补的页不换进文档 → 白跑一次视觉调用，缺的半句话照样没回来
    name: 'M102 补的页不写回文档',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    if (raw === undefined) return p',
    to: '    if (raw === undefined || extended.includes(p.page)) return p // MUTANT',
    expect: '20-28',
  },
  {
    // 不认「句号收尾」→ 第一章 17 页报 3 条假警报（24→25、25→26、42→43），
    // 全都是模型保守标记 true 但正文其实已经说完。假警报多了，真信号就被淹没了
    name: 'M103 不用末行收尾判据降噪',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '    if (pageEndsClosed(ta.text)) continue',
    to: '    // MUTANT',
    expect: '20-32',
  },
  {
    // 章范围不设上界 → 补页一路补到第 2 章的章首页（第一章实测补到了第 43 页）。
    // 变异点选在 maxPage 本身：只拿掉其中一道防线的话，另一道会把它挡住，
    // 变异就"没红"——那是两道防线都在，不是这条约束没用
    name: 'M104 补页不设章范围上界',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '  const maxPage = Math.min(docLast, chapterLastPage(doc, opts.chapter ? { chapter: opts.chapter } : {}))',
    to: '  const maxPage = docLast // MUTANT：不认章范围',
    expect: '20-38',
  },
  {
    // 章首页不进 boundaries → 习题节末页「未完」+ 下一章章首页「新开头」会被当成缺页，
    // 而章与章之间本来就没有内容连续这回事
    name: 'M105 章首页不跳过',
    file: 'packages/core/src/ingest/upgrade-pages.ts',
    from: '      set.add(s.page_from)\n      if (s.children.length) walk(s.children)',
    to: "      if (s.kind === 'exercise' || s.kind === 'answer') set.add(s.page_from) // MUTANT\n      if (s.children.length) walk(s.children)",
    expect: '20-39',
  },
  {
    // 页眉整行不删 → 它没有句末标点，会被 joinHardWraps 粘到上一行
    // （实测把第 07 题的 D 选项写成了「…只需要进行一次 10 | 2027年计算机网络考研复习指导」）
    name: 'M106 页眉整行不删',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: "      if (!m) return true\n      return (m[1] ?? '').trim().length < CHROME_MIN_TITLE",
    to: '      if (!m) return true\n      return true // MUTANT：整行页眉照留',
    expect: '17-14',
  },
  {
    // 行尾页眉不切 → 选项尾部拖着「10 | 书名」
    name: 'M107 行尾页眉不切',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: "      if (!CHROME_TAIL.test(line)) return line\n      const kept = line.replace(CHROME_TAIL, '')\n      return kept.trim().length >= CHROME_MIN_KEEP ? kept : line",
    to: "      return line // MUTANT：不切尾巴",
    expect: '17-13',
  },
  {
    // 去掉「切完太短就保留」的保护 → 一行正文被删成空串，题目凭空消失
    name: 'M108 切完不检查剩余长度',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: '      return kept.trim().length >= CHROME_MIN_KEEP ? kept : line',
    to: '      return kept // MUTANT：切空也认',
    expect: '17-16',
  },
]

/** R46 结构整形：编号语义、折叠/分组、三道兜底 */
const CASES_R46 = [
  {
    // 折叠层自己不算「已落地」→ 它被当成漏项补回顶层，包装层折叠等于没做
    name: 'M109 折叠层不记账',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '      used.add(i)\n      return n',
    to: '      return n // MUTANT：折叠层不记 used',
    expect: '21-1',
  },
  {
    // keep 只当自己落地、不覆盖整棵子树 → 它的子节点全被当成漏项补回顶层，
    // 「保留这一层」等于把这一层拆了又拼一遍
    name: 'M110 keep 不覆盖子树',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '    coverSubtree(n)\n    return n',
    to: '    return n // MUTANT：不覆盖子树',
    expect: '21-39',
  },
  {
    // 单成员分组不摊平 → 又造出一个「只有一个孩子」的新包装层
    name: 'M111 单成员分组不摊平',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '      if (kids.length === 1) {',
    to: '      if (kids.length < 0) { // MUTANT',
    expect: '21-12',
  },
  {
    // 模型把整节包进一个组时不摊平 → 包装层只是换了个名字，问题原样搬回去
    name: 'M112 唯一顶层分组不摊平',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  while (out.length === 1 && synthetic.has(out[0]!) && guard++ < 8) {',
    to: '  while (out.length === 1 && synthetic.has(out[0]!) && guard++ < 0) { // MUTANT',
    expect: '21-17',
  },
  {
    // 允许套两层分组 → 模型可以自己造层级，正是要治的「层级设计不理想」
    name: 'M113 分组允许套两层',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '      if (depth >= 1) {',
    to: '      if (depth >= 2) { // MUTANT',
    expect: '21-21',
  },
  {
    // 漏掉的编号不补回 → 模型少写一个编号，那个知识点就静默消失
    name: 'M114 漏项不补回',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  if (missing.length) {',
    to: '  if (missing.length < 0) { // MUTANT',
    expect: '21-5',
  },
  {
    // 折叠掉的内容不检查是否被承接 → 静默丢解释（1.1.3 那张对照表就是这么丢的）
    name: 'M115 折叠内容不查承接',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  if (foldedChars > 200 && note.length < foldedChars * 0.4) {',
    to: '  if (foldedChars < 0) { // MUTANT',
    expect: '21-22',
  },
  {
    // needsShape 恒真 → 3 个叶子这种结构也要白调一次模型
    name: 'M116 简单结构也要整形',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  if (nodes.length >= (opts.groupMin ?? GROUP_MIN)) return true\n  return nodes.some((n) => (n.children?.length ?? 0) > 0)',
    to: '  return true // MUTANT',
    expect: '21-23',
  },
  {
    // 节点上限失效 → 一棵 49 节点的树喂进去，模型必漏编号，补回后层级全乱
    name: 'M117 整形不设节点上限',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  if (total > SHAPE_MAX_NODES) {',
    to: '  if (total < 0) { // MUTANT',
    expect: '21-27',
  },
  {
    // 失败只留 warning、不进 failed_sections → 半成品计划看上去和完整计划一样
    name: 'M118 抽取失败不留痕',
    file: 'packages/core/src/ingest/unified.ts',
    from: '        failedSections.push({ path: e.path, code, message })',
    to: '        // MUTANT: 只留 warning',
    expect: '22-1',
  },
  {
    // 完整性判据恒为「完整」→ --apply 不再拦半成品计划
    name: 'M119 半成品计划放行',
    file: 'packages/core/src/ingest/unified.ts',
    from: '  if (failed.length === 0) return null',
    to: '  return null // MUTANT',
    expect: '22-6',
  },
  {
    // 空 token 不拦 → `includes('')` 恒真，等于整章静默重跑（最贵的那个后果）
    name: 'M120 --section 空串不拦',
    file: 'packages/core/src/ingest/unified.ts',
    from: '  if ((opts.sections?.length ?? 0) > 0 && sectionTokens.length === 0) {',
    to: '  if (false) { // MUTANT',
    expect: '22-10',
  },
  {
    // 剪树改成原地改 children → 同一份 doc 第二次计划看到被剪过的树
    name: 'M121 剪树改原树',
    file: 'packages/core/src/ingest/unified.ts',
    from: '    else if (kids.length) out.push({ ...ch, children: kids })',
    to: '    else if (kids.length) { ch.children = kids; out.push(ch) } // MUTANT',
    expect: '22-12',
  },
  {
    // --section 过滤整体失效 → 单节补跑变成整章重跑（token 白烧，且覆盖面谎报）
    name: 'M122 --section 过滤失效',
    file: 'packages/core/src/ingest/unified.ts',
    from: '  if (sectionTokens.length) {',
    to: '  if (false) { // MUTANT',
    expect: '22-8',
  },
  {
    // 抽取退回 chatDetailed → 注入替身管不到拆解，「失败节」只能靠真打模型才能测
    name: 'M123 拆解不吃注入替身',
    file: 'packages/core/src/ingest/extract-knowledge.ts',
    from: '    const r = opts.chat\n      ? await opts.chat(conf, msgs)\n      : await chatDetailed(conf, msgs, { json: true, maxTokens })',
    to: '    const r = await chatDetailed(conf, msgs, { json: true, maxTokens }) // MUTANT',
    expect: '22-1',
  },
  {
    // 同义包装层兜底整条失效 → 2.1.3 / 2.3.1 那种「多一层」又回来了
    name: 'M124 同义包装层不折',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  if (out.length === 1 && !synthetic.has(out[0]!)) {',
    to: '  if (false) { // MUTANT',
    expect: '21-40',
  },
  {
    // 只看标题相等、不管「是不是本节同义」→ 模型造的分组层也会被折掉
    name: 'M125 同义判定恒真',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  return a.length > 0 && a === b',
    to: '  return a.length > 0 // MUTANT',
    expect: '21-44',
  },
  {
    // 折叠了却不接管正文 → 包装层那 200 多字静默消失
    name: 'M126 折叠内容不并进容器正文',
    file: 'packages/core/src/ingest/shape-tree.ts',
    from: '  if (extra.length) note = [note, ...extra].filter(Boolean).join(\'\\n\\n\')',
    to: '  // MUTANT: 丢掉折叠层的正文',
    expect: '21-42',
  },
  {
    // 容器导读刷新整条关掉 → 第二章补跑时那两个 conflict 又回来了
    name: 'M127 容器导读不刷新',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '            refreshContainers &&\n',
    to: '            false && // MUTANT\n',
    expect: '9-1',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    // 忽略「有没有被人工编辑过」→ 人写的东西被机器导读冲掉
    name: 'M128 容器刷新不看 edit_count',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '            (hit.edit_count ?? 0) === 0',
    to: '            true // MUTANT',
    expect: '9-3',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    // 叶子也享受容器规则 → 手写笔记被机器重写稿覆盖
    name: 'M129 容器规则不管两边是不是容器',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '            (node.children?.length ?? 0) > 0 &&\n',
    to: '            true && // MUTANT\n',
    expect: '9-9',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M130 关掉跨层认领（回到只按同父匹配）',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '        if (!hit && crossLevel) {',
    to: '        if (false) { // MUTANT',
    expect: '10-1',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M131 标题键不剥括注',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: "  const stripped = titleKey(String(title ?? '').replace(/[（(][^（()）]*[）)]/g, ''))",
    to: "  const stripped = titleKey(String(title ?? '')) // MUTANT",
    expect: '10-1',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M132 同名多条也随便认一个',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '          if (cands.length === 1) {',
    to: '          if (cands.length >= 1) { // MUTANT',
    expect: '10-7',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M133 冲突改挂时顺手把正文也覆盖了',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: "            item.action = moved ? 'update' : 'conflict'\n            item.keep_content = moved",
    to: "            item.action = moved ? 'update' : 'conflict'\n            item.keep_content = false // MUTANT",
    expect: '10-15',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M134 改挂只改正文、不写 parent_id',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '          if (op.item.moved_from) {',
    to: '          if (false) { // MUTANT',
    expect: '10-13',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M135 missing 不看全局认领（跨层认领的节点仍报漏抽）',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '        if (claimed.has(k.knowledge_id)) continue',
    to: '        if (false) continue // MUTANT',
    expect: '10-17',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M136 标题对齐不管容器/叶子类型',
    file: 'packages/core/src/ingest/align-titles.ts',
    from: '    if (isContainer !== target.isContainer) {',
    to: '    if (false) { // MUTANT',
    expect: '23-12',
  },
  {
    name: 'M137 同一个旧标题可以被指认两次',
    file: 'packages/core/src/ingest/align-titles.ts',
    from: '    if (used.has(title)) {',
    to: '    if (false) { // MUTANT',
    expect: '23-9',
  },
  {
    name: 'M138 模型自造的标题也当成库里的',
    file: 'packages/core/src/ingest/align-titles.ts',
    from: '    const target = byTitle.get(title)',
    to: '    const target = byTitle.get(title) ?? existing[0] // MUTANT',
    expect: '23-11',
  },
  {
    name: 'M139 对齐计划落不下去（apply 不改标题）',
    file: 'packages/core/src/ingest/align-titles.ts',
    from: '      return { ...n, title, children }',
    to: '      return { ...n, children } // MUTANT',
    expect: '23-6',
  },
  {
    name: 'M140 只差括注的也白改一遍',
    file: 'packages/core/src/ingest/align-titles.ts',
    from: '    if (mergeKey(node.title) === mergeKey(title)) {',
    to: '    if (false) { // MUTANT',
    expect: '23-3',
  },
  {
    name: 'M144 改挂不防环（能把自己挂到后代下）',
    file: 'packages/core/src/ingest/knowledge-merge.ts',
    from: '            if (realParent && this.isDescendantOf(realParent, k0)) {',
    to: '            if (false) { // MUTANT',
    expect: '11-1',
    test: 'scripts/test-knowledge-merge.ts',
  },
  {
    name: 'M143 录入流水线不做标题对齐',
    file: 'packages/core/src/ingest/unified.ts',
    from: '  if (opts.align !== false) {',
    to: '  if (false) { // MUTANT',
    expect: '24-1',
  },
  {
    name: 'M142 容器也交给模型改名',
    file: 'packages/core/src/ingest/align-titles.ts',
    from: '    if (isContainer) {',
    to: '    if (false) { // MUTANT',
    expect: '23-3',
  },
  {
    name: 'M141 库里是空也去调模型',
    file: 'packages/core/src/ingest/align-titles.ts',
    from: '  if (existing.length === 0) return { renames: [], warnings }',
    to: '  if (false) return { renames: [], warnings } // MUTANT',
    expect: '23-15',
  },
]

/**
 * R49：索引新鲜度（vec_index_state + 增量重建）。
 * 这一组守的是「索引会不会静默变旧」——变旧时检索不报错，只是漏召回，
 * 表现成模型把库里已有的节点判 create。
 */
const CASES_R49 = [
  {
    // 只看「vec_map 里有没有行」，正文改过也认不出来 → 索引永远停在旧版本
    name: 'M145 判新鲜度忽略正文漂移',
    file: 'packages/core/src/services/search-service.ts',
    from: '           AND (s.knowledge_id IS NULL OR s.content_hash <> k.content_hash)',
    to: '           AND (s.knowledge_id IS NULL)',
    expect: '5-3',
    test: 'scripts/test-search.ts',
  },
  {
    // limit 不生效 → 说好「先补 1 个看看」结果全补了，报告里 remaining 也永远是 0
    name: 'M146 增量重建无视 limit 截断',
    file: 'packages/core/src/services/search-service.ts',
    from: '    const picked = opts.limit ? all.slice(0, opts.limit) : all',
    to: '    const picked = all // MUTANT',
    expect: '5-5',
    test: 'scripts/test-search.ts',
  },
  {
    // 先记「已索引」再去 embed → embed 一失败就留下「看着新鲜、其实没索引」的节点，
    // 之后每次检查都跳过它，检索永远少这一条
    name: 'M147 先记索引状态再 embed',
    file: 'packages/core/src/services/search-service.ts',
    from: '    const ids = picked.map((s) => s.knowledge_id)',
    to: '    const ids = picked.map((s) => s.knowledge_id)\n    for (const id of ids) this.recordState(id) // MUTANT',
    expect: '5-6',
    test: 'scripts/test-search.ts',
  },
  {
    // 增量重建不落状态 → 下次检查又把它们当过期，每次 reindex 都白跑一遍
    name: 'M148 增量重建不写索引状态',
    file: 'packages/core/src/services/search-service.ts',
    from: '    // 状态必须在向量写成功之后记：先记再写，embed 失败就会留下「看着新鲜、其实没索引」\n    for (const id of ids) this.recordState(id)',
    to: '    // MUTANT\n    if (false) for (const id of ids) this.recordState(id)',
    expect: '5-2',
    test: 'scripts/test-search.ts',
  },
  {
    // 单点写后索引不落状态（server 的 autoIndex 走这条）→ 每次写都制造一批假过期
    name: 'M149 单点索引不写状态',
    file: 'packages/core/src/services/search-service.ts',
    from: '    const n = this.writeVectors(vectors, this.nextRowId())\n    for (const id of ids) this.recordState(id)\n    return n',
    to: '    const n = this.writeVectors(vectors, this.nextRowId())\n    return n // MUTANT',
    expect: '5-7',
    test: 'scripts/test-search.ts',
  },
  {
    // 换 embedding 模型（维度变）后不清状态 → 向量表空了，状态还说「已索引」，检索永远空
    name: 'M150 换模型清空向量表却留着状态',
    file: 'packages/core/src/services/search-service.ts',
    from: '      // 维度变了 = 换了 embedding 模型，旧状态全部作废，否则会「看着新鲜实际没索引」\n      this.db.prepare(`DELETE FROM ${STATE_TABLE}`).run()',
    to: '      // MUTANT',
    expect: '5-9',
    test: 'scripts/test-search.ts',
  },
  {
    // 老库升级不认领已有索引 → 第一次检查把全库报成过期，白烧一遍 embedding
    name: 'M151 老库升级不认领已有索引',
    file: 'packages/core/src/services/search-service.ts',
    from: '    if (row.n > 0) return',
    to: '    if (true) return // MUTANT',
    expect: '5-10',
    test: 'scripts/test-search.ts',
  },
]

/**
 * R50：知识点体检（kg-doctor）。
 * 体检的价值全在「分级准不准」：把合法同名报成重复，人就不再看了；
 * 把真重复藏在 info 里，等于没报。
 */
const CASES_R50 = [
  {
    // 跨父同名一律不当「疑似重复」→ 洗稿式重述（同一概念两处各写一遍）全掉进 info，没人看
    name: 'M152 跨父同名的正文重合判据失效',
    file: 'packages/core/src/ingest/kg-doctor.ts',
    from: '        : best >= NEAR_DUP_THRESHOLD',
    to: '        : false // MUTANT',
    expect: '1-3',
    test: 'scripts/test-doctor.ts',
  },
  {
    // 不查父子同名 → 分组层和它唯一的子节点取了同一个名字，这类永远查不出来
    name: 'M153 不检测父子同名',
    file: 'packages/core/src/ingest/kg-doctor.ts',
    from: '      list.some((x) => list.some((y) => x !== y && isAncestor(x.knowledge_id, y.knowledge_id)))',
    to: '      false // MUTANT',
    expect: '1-2',
    test: 'scripts/test-doctor.ts',
  },
  {
    // 不剥括注 → 「香农定理」和「香农定理（Shannon Theorem）」永远配不上对
    name: 'M154 同名判定不剥括注',
    file: 'packages/core/src/ingest/kg-doctor.ts',
    from: '    const k = mergeKey(r.title)',
    to: '    const k = r.title // MUTANT',
    expect: '1-5',
    test: 'scripts/test-doctor.ts',
  },
  {
    // 父被软删的子节点查不出来 → 这类节点面板里直接消失，人根本不知道它还在
    name: 'M155 不检测「父已软删」',
    file: 'packages/core/src/ingest/kg-doctor.ts',
    from: "    else if (p.deleted_at !== null) broken.push({ ...toNode(r), reason: 'parent-deleted' })",
    to: '    else if (false) broken.push({ ...toNode(r), reason: \'parent-deleted\' }) // MUTANT',
    expect: '1-7',
    test: 'scripts/test-doctor.ts',
  },
  {
    // 阈值失效 → 同父下任意两段正文都被报成「高度重合」，报告立刻变成噪声
    name: 'M156 正文重合阈值失效',
    file: 'packages/core/src/ingest/kg-doctor.ts',
    from: '        if (s >= NEAR_DUP_THRESHOLD) {',
    to: '        if (s >= 0) { // MUTANT',
    expect: '1-6b',
    test: 'scripts/test-doctor.ts',
  },
  {
    // 不判空正文 → 所有叶子都成「空叶子」
    name: 'M157 空叶子不看正文长度',
    file: 'packages/core/src/ingest/kg-doctor.ts',
    from: '    .filter((r) => !hasChildren.has(r.knowledge_id) && r.content.trim().length === 0)',
    to: '    .filter((r) => !hasChildren.has(r.knowledge_id)) // MUTANT',
    expect: '1-8',
    test: 'scripts/test-doctor.ts',
  },
]

let good = 0
let bad = 0
// `--only M118,M119` 或 `--only 整形`：只跑名字/编号命中的变异。

const CASES_R51 = [
  {
    // 全名和剥括注的核心名会命中同一处，不去重就对同一句给出两条一样的建议
    name: 'M158 同一处的重复命中不去重',
    file: 'packages/core/src/ingest/consistency.ts',
    from: '        if (taken.some(([s, e]) => oStart < e && s < oEnd)) continue\n        taken.push([oStart, oEnd])',
    to: '        taken.push([oStart, oEnd]) // MUTANT',
    expect: '1-1',
    test: 'scripts/test-consistency.ts',
  },
  {
    // PDF 抽出的正文有字间空格，逐个空格写匹配会全漏
    name: 'M159 匹配时不压掉空白',
    file: 'packages/core/src/ingest/consistency.ts',
    from: "    if (/\\s/.test(ch)) continue",
    to: '    if (false) continue // MUTANT',
    expect: '1-8',
    test: 'scripts/test-consistency.ts',
  },
  {
    name: 'M160 maxPerRow 不生效',
    file: 'packages/core/src/ingest/consistency.ts',
    from: '        if (++n >= maxPerRow) break',
    to: '        n++ // MUTANT',
    expect: '1-7',
    test: 'scripts/test-consistency.ts',
  },
  {
    // 不剥括注就只有全名一种说法，标题带括注的节点一个都召不回来
    name: 'M161 标题变体不剥括注',
    file: 'packages/core/src/ingest/consistency.ts',
    from: "  const core = t.replace(/[（(][^（()）]*[）)]\\s*$/, '').trim()",
    to: '  const core = t // MUTANT',
    expect: '1-11',
    test: 'scripts/test-consistency.ts',
  },
  {
    // 只比整标题，旧正文里用的短说法（「最小帧长」 vs 标题「以太网最小帧长的确定」）一句都召不回来
    name: 'M168 不做片段召回',
    file: 'packages/core/src/ingest/consistency.ts',
    from: '  const needles = mentionNeedles(target.title).filter((s) => s.length >= 3)',
    to: "  const needles = variants.map((v) => v.replace(/\\s+/g, '')).filter((s) => s.length >= 3) // MUTANT",
    expect: '1-12',
    test: 'scripts/test-consistency.ts',
  },
  {
    // 用 replace(sql, 新) 时若 old 已不在（上一条改动把它吞了），SQLite 会静默什么都不替换，
    // 报告却写着「已写入 N 处」
    name: 'M169 写库时不再核对 old 是否仍命中一次',
    file: 'packages/core/src/services/draft-locate-service.ts',
    from: '        if (n !== 1) {',
    to: '        if (false) { // MUTANT',
    expect: '5-3',
    test: 'scripts/test-consistency.ts',
  },
  {
    name: 'M162 不校验 old 是否只改给定那一句',
    file: 'packages/core/src/ingest/consistency.ts',
    from: "  if (!ctx.sentence.includes(p.old)) return 'old 不在本次给出的句子里（模型改写到范围外了）'",
    to: "  if (false) return '' // MUTANT",
    expect: '2-2',
    test: 'scripts/test-consistency.ts',
  },
  {
    name: 'M163 全文命中多次也照样替换',
    file: 'packages/core/src/ingest/consistency.ts',
    from: '  if (n > 1) return `全文中命中 ${n} 次，不敢批量替换`',
    to: "  if (false) return '' // MUTANT",
    expect: '2-6',
    test: 'scripts/test-consistency.ts',
  },
  {
    name: 'M164 允许改后比原文短很多',
    file: 'packages/core/src/ingest/consistency.ts',
    from: "  if (p.next.length < p.old.length * 0.6) return '改后比原文短太多（模型把句子删了）'",
    to: "  if (false) return '' // MUTANT",
    expect: '2-4',
    test: 'scripts/test-consistency.ts',
  },
  {
    // link 曾经就是这么坏的：只记账、不建边，报告看着像处理过
    name: 'M165 link 不建关联边',
    file: 'packages/core/src/services/draft-locate-service.ts',
    from: "          if (n.action === 'link' && n.target_id && n.target_id !== k.knowledge_id) {",
    to: '          if (false) { // MUTANT',
    expect: '3-3',
    test: 'scripts/test-consistency.ts',
  },
  {
    // 不拆边就留下指向已删节点的悬空边，面板 JOIN 过滤后查不出来
    name: 'M166 回滚时不拆关联边',
    file: 'packages/core/src/services/draft-locate-service.ts',
    from: "          if (typeof relId === 'string' && !dryRun) this.relations.delete(relId)",
    to: '          if (false) this.relations.delete(relId) // MUTANT',
    expect: '3-7',
    test: 'scripts/test-consistency.ts',
  },
  {
    // 一致性检查默认必须是「只报告」：mock 的提议一旦直接写库，想撤就晚了
    name: 'M167 默认也写库',
    file: 'packages/core/src/services/draft-locate-service.ts',
    from: '    if (!opts.apply) {\n      return { batch: null, scanned, mentions, proposals, rejected, writeSkipped: [], applied: 0 }\n    }',
    to: '    if (false) { // MUTANT\n      return { batch: null, scanned, mentions, proposals, rejected, writeSkipped: [], applied: 0 }\n    }',
    expect: '4-5',
    test: 'scripts/test-consistency.ts',
  },
]

/** R52：体检修复器（合并/改名/改挂 + 整批回滚）。每条对应一个「静默丢数据」的形态。 */
const REPAIR = 'packages/core/src/services/repair-service.ts'
const CASES_R52 = [
  {
    // 最老的一类坑：预演不该真动手。这条不守，--dry 跑完数据就变了，回滚还找不到它
    name: 'M170 dry-run 也执行软删',
    file: REPAIR,
    from: '        if (!dryRun) this.knowledge.softDelete(src.knowledge_id)',
    to: '        this.knowledge.softDelete(src.knowledge_id) // MUTANT',
    expect: '3-0',
    test: 'scripts/test-repair.ts',
  },
  {
    // dry-run 拿不到快照 → 报告说「迁 0 条边」，真跑迁了 2 条。预演成了另一个版本的执行
    name: 'M171 dry-run 不取快照',
    file: REPAIR,
    from: '        questions: this.questionsOf(src.knowledge_id),',
    to: '        questions: dryRun ? [] : this.questionsOf(src.knowledge_id), // MUTANT',
    expect: '3-0',
    test: 'scripts/test-repair.ts',
  },
  {
    // 校验没过却算进成功计数：报告写「合并 1 次」，其实一条没动
    // 注意：删掉 `if (r.ok)` 会让后面的 else 悬空，变异体自己就语法错了（不算「被抓到」）
    name: 'M172 失败的条目也算成功',
    file: REPAIR,
    from: '          if (r.ok) stats.merge = (stats.merge ?? 0) + 1',
    to: '          if (true) stats.merge = (stats.merge ?? 0) + 1 // MUTANT',
    expect: '3-39',
    test: 'scripts/test-repair.ts',
  },
  {
    // 回滚只看「这条边现在在哪」，会把 keeper 本来就有那条当成「搬过去的」再搬走
    name: 'M173 回滚不区分搬走还是丢弃',
    file: REPAIR,
    from: '          const wasDropped = droppedQ.has(q.question_id)',
    to: '          const wasDropped = false // MUTANT',
    expect: '3-16',
    test: 'scripts/test-repair.ts',
  },
  {
    // 子节点不跟着提走 = 整棵子树凭空消失（它们留在已删的父节点下，面板 JOIN 后查不出来）
    name: 'M174 合并不搬子节点',
    file: REPAIR,
    from: '          if (!dryRun) this.knowledge.update(kid.knowledge_id, { parent_id: p.keepId })',
    to: '          if (false) this.knowledge.update(kid.knowledge_id, { parent_id: p.keepId }) // MUTANT',
    expect: '3-3',
    test: 'scripts/test-repair.ts',
  },
  {
    // 重复的挂载边不删 → 留一条指向已删节点的悬空边，题库侧 JOIN 后它就是个黑洞
    name: 'M175 重复的挂载边不删',
    file: REPAIR,
    from: "                  'DELETE FROM question_knowledge WHERE question_id = ? AND knowledge_id = ?',",
    to: "                  'DELETE FROM question_knowledge WHERE question_id = ? AND knowledge_id = ? AND 1 = 0', // MUTANT",
    expect: '3-6',
    test: 'scripts/test-repair.ts',
  },
  {
    name: 'M176 源节点不软删',
    file: REPAIR,
    from: '        if (!dryRun) this.knowledge.softDelete(src.knowledge_id)',
    to: '        if (false) this.knowledge.softDelete(src.knowledge_id) // MUTANT',
    expect: '3-2',
    test: 'scripts/test-repair.ts',
  },
  {
    // 不查同层 → 改完名还是重名，等于白改一次
    name: 'M177 改名不查同级重名',
    file: REPAIR,
    from: '      if (mergeKey(s.title) === wantKey) {',
    to: '      if (false) { // MUTANT',
    expect: '4-5',
    test: 'scripts/test-repair.ts',
  },
  {
    // 只加括注不算区分（「应用层」vs「应用层（OSI）」剥掉括注还是同一个键）
    name: 'M178 改名只按字面比较',
    file: REPAIR,
    from: '      if (mergeKey(s.title) === wantKey) {',
    to: '      if (s.title === next) { // MUTANT',
    expect: '4-9',
    test: 'scripts/test-repair.ts',
  },
  {
    name: 'M179 空标题也放行',
    file: REPAIR,
    from: "    if (!next) return { ok: false, proposal: p, error: '未指定新标题（区分两个同名概念必须先定名）' }",
    to: "    if (false) return { ok: false, proposal: p, error: 'x' } // MUTANT",
    expect: '4-4',
    test: 'scripts/test-repair.ts',
  },
  {
    // 挂到自己的后代下面 → 父链成环，父级递归查询直接炸
    name: 'M180 改挂不防环',
    file: REPAIR,
    from: '      if (this.isAncestor(p.id, p.toParentId)) {',
    to: '      if (false) { // MUTANT',
    expect: '5-5',
    test: 'scripts/test-repair.ts',
  },
  {
    name: 'M181 允许挂到自己身上',
    file: REPAIR,
    from: "      if (p.toParentId === p.id) return { ok: false, proposal: p, error: '不能挂到自己身上' }",
    to: "      if (false) return { ok: false, proposal: p, error: 'x' } // MUTANT",
    expect: '5-4',
    test: 'scripts/test-repair.ts',
  },
  {
    // 源是 keeper 的祖先时，把源的孩子提给 keeper 会让 keeper 挂到自己的后代下
    name: 'M182 合并成环也不拦',
    file: REPAIR,
    from: '      if (this.isAncestor(id, p.keepId)) {',
    to: '      if (false) { // MUTANT',
    expect: '3-36',
    test: 'scripts/test-repair.ts',
  },
  {
    // 留下正文残缺的那份 → 合并等于丢一半内容
    name: 'M183 keeper 选了最短的那份',
    file: REPAIR,
    from: '      b.kids - a.kids || b.len - a.len || b.qs - a.qs || a.create_time.localeCompare(b.create_time),',
    to: '      b.kids - a.kids || a.len - b.len || b.qs - a.qs || a.create_time.localeCompare(b.create_time), // MUTANT',
    expect: '6-17',
    test: 'scripts/test-repair.ts',
  },
  {
    // near-dup 两边标题不同、可能是不同侧重的内容，用 keep 会静默丢掉一边
    name: 'M184 near-dup 用 keep 政策',
    file: REPAIR,
    from: "        contentPolicy: 'union',",
    to: "        contentPolicy: 'keep', // MUTANT",
    expect: '6-15',
    test: 'scripts/test-repair.ts',
  },
  {
    // 上提时从自己开始算 → 目标父就是自己，等于没修
    name: 'M185 坏节点上提到自己',
    file: REPAIR,
    from: '    for (let i = chain.length - 2; i >= 0; i--) {',
    to: '    for (let i = chain.length - 1; i >= 0; i--) { // MUTANT',
    expect: '6-10',
    test: 'scripts/test-repair.ts',
  },
  {
    // 同一个源上挂着两条等价关系边时，第二条撞主键（换来的往往是整批事务回滚）
    name: 'M186 关系迁移不查批内重复',
    file: REPAIR,
    from: '    if (claimed.has(key) || exists(ns, nt, r.relation_type)) {',
    to: '    if (exists(ns, nt, r.relation_type)) { // MUTANT',
    expect: '2-5',
    test: 'scripts/test-repair.ts',
  },
  {
    name: 'M187 自环关系不丢弃',
    file: REPAIR,
    from: "    if (ns === nt) return { ...base, outcome: 'drop-self-loop' as const }",
    to: '    if (false) return { ...base, outcome: \'drop-self-loop\' as const } // MUTANT',
    expect: '2-3',
    test: 'scripts/test-repair.ts',
  },
  {
    // union 政策下，一边是另一边的子串说明是同一段话贴了两遍
    name: 'M188 union 不判子串',
    file: REPAIR,
    from: '  if (a.includes(b) || b.includes(a)) return a.length >= b.length ? a : b',
    to: '  // MUTANT: 不判子串',
    expect: '1-5',
    test: 'scripts/test-repair.ts',
  },
  {
    // 源节点没恢复 = 合并算了但「被并的那份」从此只在面板上消失
    name: 'M189 回滚不恢复删除状态',
    file: REPAIR,
    from: '            deleted_at: node.deleted_at,',
    to: '            deleted_at: nowIso(), // MUTANT',
    expect: '3-13',
    test: 'scripts/test-repair.ts',
  },
  {
    // keeper 的正文被替换过必须还原，否则「回滚成功」的提示是假的
    name: 'M190 回滚不还原正文',
    file: REPAIR,
    from: "        } else if (kind === 'merge-content') {\n          if (typeof before.content === 'string' && !dryRun) {",
    to: "        } else if (kind === 'merge-content') {\n          if (typeof before.content === 'string' && !dryRun && false) { // MUTANT",
    expect: '3-17',
    test: 'scripts/test-repair.ts',
  },
  {
    name: 'M191 回滚的 dry-run 也写库',
    file: REPAIR,
    from: '        if (!dryRun) {\n          this.restoreRow(it.knowledge_id, {\n            parent_id: node.parent_id,',
    to: '        if (true) { // MUTANT\n          this.restoreRow(it.knowledge_id, {\n            parent_id: node.parent_id,',
    expect: '7-3',
    test: 'scripts/test-repair.ts',
  },
  {
    // 快照记错 = 回滚把子节点又放回 keeper 底下，「还原」成了二次修改
    name: 'M192 子节点快照记成新父',
    file: REPAIR,
    from: "          before: { kind: 'merge-child', parent_id: kid.parent_id, edit_count: kid.edit_count },",
    to: "          before: { kind: 'merge-child', parent_id: p.keepId, edit_count: kid.edit_count }, // MUTANT",
    expect: '3-14',
    test: 'scripts/test-repair.ts',
  },
  {
    // 父子同名时留群体名改子节点；两条一起改就白改了一次（还是同名）
    name: 'M193 nested 给两条都改名',
    file: REPAIR,
    from: '          if (n.knowledge_id === parentId) continue',
    to: '          if (false) continue // MUTANT',
    expect: '6-8',
    test: 'scripts/test-repair.ts',
  },
  {
    // 回滚用 repo.update() 会把还原本身再记成一次编辑，edit_count 只增不减 ——
    // 「回滚成功」的提示是真的，但节点看起来被反复改过
    name: 'M194 回滚不还原 edit_count',
    file: REPAIR,
    from: "    if (patch.edit_count !== undefined) put('edit_count', patch.edit_count)",
    to: "    if (false) put('edit_count', patch.edit_count) // MUTANT",
    expect: '3-43',
    test: 'scripts/test-repair.ts',
  },
  {
    // content_hash 靠「按同样口径重算」而不是写回原值：口径哪天变了就还原不回去了
    name: 'M195 content_hash 靠重算不写回',
    file: REPAIR,
    from: "    if (patch.content_hash !== undefined) put('content_hash', patch.content_hash)",
    to: "    // MUTANT: 不写回原值，走重算分支",
    expect: '3-44',
    test: 'scripts/test-repair.ts',
  },
]

/** R53：PDF 导出。核心是「题目要跟着知识点走」「版式开关不能是摆设」「统计要诚实」。 */
const CASES_R53 = [
  {
    // 子树导出又退回「只取子节点」——章的导语、章上挂的题、参考文献全被吞掉
    name: 'M196 子树导出丢根节点',
    file: 'packages/core/src/services/export-service.ts',
    from: '    const roots = rootNode ? [rootNode] : (byParent.get(null) ?? [])',
    to: '    const roots = rootNode ? (byParent.get(rootNode.knowledge_id) ?? []) : (byParent.get(null) ?? [])',
    expect: '[5]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M197 根节点也被编号',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: "      const num = depth === 0 ? '' : counters.slice(1, depth + 1).join('.')",
    to: "      const num = counters.slice(0, depth + 1).join('.')",
    expect: '[8]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    // 高亮不再过行内解析 → ==$n$-PDU== 又变成字面 "$n$-PDU"
    name: 'M198 高亮内部不过行内解析',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: "          return { type: 'cloze', raw: mm[0] ?? raw, text: raw, body, hint, tokens: lexer.inlineTokens(body) }",
    to: "          return { type: 'cloze', raw: mm[0] ?? raw, text: raw, body, hint, tokens: [] }",
    expect: '[13]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M199 一题多挂不去重',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: '          if (dedupe && claimed.has(q.question_id)) {',
    to: '          if (false && dedupe && claimed.has(q.question_id)) {',
    expect: '[24]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M200 去重次数不计入统计',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: '            skipped += 1',
    to: '            skipped += 0',
    expect: '[25]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M201 answers=exclude 失效',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: "            html += this.renderQuestion(q, i + 1, o.answers !== 'exclude')",
    to: '            html += this.renderQuestion(q, i + 1, true)',
    expect: '[33]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M202 题目不再随节点输出',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: "      const inline = o.questions !== 'appendix'",
    to: '      const inline = false',
    expect: '[16]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M203 maxDepth 不起作用',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: '      if (maxDepth != null && depth > maxDepth) continue',
    to: '      if (false) continue',
    expect: '[35]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    // 选项自带的 `A.` 不再剥掉 → 渲染成「A. A. 甲选项」
    name: 'M204 选项前缀不剥',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: "  return s.replace(/^\\s*[A-Ha-h]\\s*[.、)．:：]\\s*/, '').trim()",
    to: '  return s.trim()',
    expect: '[20]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M205 refs=false 失效',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: '      if (o.refs !== false) {',
    to: '      if (true) {',
    expect: '[41]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M206 目录重复列出根节点',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: '        if (item.depth === 0) continue // 根就是封面标题，不再重复一行',
    to: '        if (false) continue',
    expect: '[31]',
    test: 'scripts/test-pdf-export.ts',
  },
  {
    name: 'M207 一级节不分页',
    file: 'packages/core/src/services/pdf-export-service.ts',
    from: '      if (depth > 0 && pageBreakDepth != null && depth === pageBreakDepth) {',
    to: '      if (false) {',
    expect: '[4]',
    test: 'scripts/test-pdf-export.ts',
  },
]

/**
 * R54：一题一段（结构层）时的逐题标号。
 *
 * 核心只有一条：**题号是已知事实时，不能三题共用一个标签**。
 * 共用标签不会让任何统计数字变化，只会让配图/溯源/回改静默指到错题上——
 * 这类错只能靠断言钉住。
 */
const CASES_R54 = [
  {
    // 不用逐段标签：3 题都标成「第1题」，配图归位与溯源全指到第一题
    name: 'M208 一题一段仍共用整批标签',
    file: EXTRACT,
    from: '    const perSeg = aligned && raws.length === batch.length ? batch : null',
    to: '    const perSeg = null',
    expect: '3-18',
  },
  {
    // 页码仍取整批首尾：第 2 题会被标成 p1（同一批里跨页时定位回不到原文）
    name: 'M209 逐题标号但页码取整批',
    file: EXTRACT,
    from: '      const firstPage = seg?.page_from ?? batch[0]?.page_from ?? 1',
    to: '      const firstPage = batch[0]?.page_from ?? 1',
    expect: '3-19',
  },
  {
    // 喂 N 题回 M 题也按下标硬配：对应关系是猜的，图会挂到「顺序对上、题目不对」的题上
    name: 'M210 题数不符也硬配',
    file: EXTRACT,
    from: '    const perSeg = aligned && raws.length === batch.length ? batch : null',
    to: '    const perSeg = aligned ? batch : null',
    expect: '3-21',
  },
  {
    // 单块失败不记账：统计行一切正常，实际少了一整块的题
    name: 'M212 失败块不计数',
    file: EXTRACT,
    from: '      failedBlocks++',
    to: '      void 0',
    expect: '25-2',
  },
  {
    // 抽题沿用客户端默认 180s：这个端点的抽题调用稳定 110–300s，实测第 4 块连撞两次
    name: 'M213 抽题超时用默认 180s',
    file: EXTRACT,
    from: '            { json: true, maxTokens, temperature: opts.temperature ?? 0, timeoutMs: opts.timeoutMs ?? 300_000 },',
    to: '            { json: true, maxTokens, temperature: opts.temperature ?? 0 },',
    expect: '25-5',
  },
  {
    // 计数不符不留痕：题号错位在报告里一个字都看不到
    name: 'M211 计数不符不留痕',
    file: EXTRACT,
    from: `    if (aligned && !perSeg) {
      issues.push({
        index: -1,
        kind: 'count_mismatch',`,
    to: `    if (false) {
      issues.push({
        index: -1,
        kind: 'count_mismatch',`,
    expect: '3-20',
  },
  {
    // 整串 parse 侧车 stdout：MuPDF 的 xref 警告混在 JSON 前面 → 中文 PDF 仍被判成扫描件
    name: 'M214 侧车 stdout 不做逐行容错',
    file: 'packages/core/src/ingest/parse.ts',
    from: '      return JSON.parse(line) as NativeTextOut',
    to: '      return JSON.parse(stdout) as NativeTextOut // MUTANT',
    expect: '26-1',
  },
  {
    // 页眉正则写死书名：换一本教材（2027王道操作系统）整条判据失效
    name: 'M215 页眉又硬编码书名',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: '  /^\\s*\\d{0,3}\\s*20\\d{2}\\s*年[^\\n]{0,30}(?:考研|复习指导|教材|讲义|教程|习题|指南)[^\\n]{0,12}\\s*$/,',
    to: "  /^\\s*\\d{0,3}\\s*20\\d{2}\\s*年\\s*计算机网络.*$/, // MUTANT",
    expect: '27-3',
  },
  {
    // 只删书眉、不删紧邻的独立页码：页码被 joinHardWraps 粘进正文（「…概述5」）
    name: 'M216 不删书眉相邻页码',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: `    for (const j of [i - 1, i + 1]) {
      if (j >= 0 && j < lines.length && isPageNumberLine(lines[j]!)) drop.add(j)
    }`,
    to: '    // MUTANT: 不删相邻页码',
    expect: '27-6',
  },
  // R63：清洗产物（md）直接导入 —— 一节都认不出来 / 选项被中文枚举切坏
  {
    // `、`/`。` 不设「行首或宽间距」门槛：`A、B、C 三站` 变成一组假选项
    name: 'M217 、分隔符不看位置',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '    if (/[、。]/.test(sep) && !atLineOrWideGap(text, m.index)) continue',
    to: '    // MUTANT: 不判位置',
    expect: '17-18',
  },
  {
    // 无描述 alt 也删图注行：`![图 1](…)` 时图注是这张图唯一的说明
    name: 'M219 无描述 alt 也删图注',
    file: 'packages/core/src/ingest/text-clean.ts',
    from: "      if (img && (img[1] ?? '').replace(/\\s/g, '').length >= 6) continue",
    to: '      if (img) continue // MUTANT',
    expect: '17-27',
  },
  {
    // 图排在选项后面时最后一项吞到图注里（D 选项 = "512m ⟦图：…⟧ ![…](…)"）
    name: 'M222 图被吞进最后一个选项',
    file: 'packages/core/src/ingest/exercise-sheet.ts',
    from: '  const tailEnd = figAt >= 0 ? figAt : text.length',
    to: '  const tailEnd = text.length // MUTANT',
    expect: '17-28',
  },
  {
    // parsePlain 不剥 Markdown：`# 第3章` 挡住 buildOutline 的行首匹配，整本一章都认不出
    name: 'M220 md 解析不剥标记',
    file: 'packages/core/src/ingest/parse.ts',
    from: '    const clean = stripMarkdownMarks(p.text)',
    to: '    const clean = p.text // MUTANT',
    expect: '28-1',
  },
  {
    // 开头就是章标题时不补回起点：章被切掉，`--chapter 第3章` 报「没匹配到任何章」
    name: 'M221 章标题被切入点切掉',
    file: 'packages/core/src/ingest/outline.ts',
    from: '  if (head < 0) return start',
    to: '  if (true) return start // MUTANT',
    test: 'scripts/test-knowledge-merge.ts',
    expect: '1-21',
  },
]

// 加完新用例先单跑，几十条一起跑一轮要一个多小时，改一个错别字不值得。
const onlyArg = process.argv.indexOf('--only')
const only = onlyArg >= 0 ? String(process.argv[onlyArg + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : []
const allCases = [
  ...CASES,
  ...CASES_R38,
  ...CASES_R39,
  ...CASES_R40,
  ...CASES_R41,
  ...CASES_R42,
  ...CASES_R44,
  ...CASES_R46,
  ...CASES_R49,
  ...CASES_R50,
  ...CASES_R51,
  ...CASES_R52,
  ...CASES_R53,
  ...CASES_R54,
]
for (const raw of allCases) {
  if (only.length && !only.some((k) => raw.name.includes(k))) continue
  const orig = readFileSync(raw.file, 'utf8')
  // 仓库文件是 CRLF（git autocrlf），js 里写的多行片段是 LF —— 必须按实际换行符改写，否则永远匹配不上
  const crlf = orig.includes('\r\n')
  const c = {
    ...raw,
    from: crlf ? raw.from.replace(/\n/g, '\r\n') : raw.from,
    to: crlf ? raw.to.replace(/\n/g, '\r\n') : raw.to,
  }
  if (!orig.includes(c.from)) {
    console.log(`✗ ${c.name}：变异点没匹配上（实现改了？）`)
    bad++
    continue
  }
  writeFileSync(c.file, orig.replace(c.from, c.to))
  // 被打断（Ctrl-C / 超时 SIGTERM）时 ensureCleanup 一定没人跑，变异就留在源码里了。
  // 实测漏过一次：`if (false) { // MUTANT` 留在 link.ts 里，之后每轮测试都多一条 ✗，
  // 而执行器只认「第一行 ✗」→ 后面的变异全被判成「抓到了」。
  current = { file: c.file, orig }
  let res
  try {
    res = runTest(c.test)
  } finally {
    writeFileSync(c.file, orig) // 无论如何先还原
    current = null
  }
  const lines = res.out.split('\n')
  const failedLine = lines.find((l) => l.includes('✗'))
  // 判据是「**有没有一条** ✗ 命中期望的用例编号」，不是「第一行 ✗ 是不是它」：
  // 任何无关的既有失败都会把后者带偏，让所有变异看起来都被抓到了
  const hitExpected = lines.some((l) => l.includes('✗') && l.includes(c.expect))
  if (!res.ok && hitExpected) {
    console.log(`✓ ${c.name} → 变红（${failedLine?.includes(c.expect) ? '' : `注意：另有先红的 ${failedLine?.trim().slice(0, 60)}；`}命中 ${c.expect}）`)
    good++
  } else if (!res.ok) {
    // 崩溃（语法错 / SQL 错）也会让测试失败，但**不是断言变红**，不能算抓到。
    // 早先这里并进「没变红（测试全过）」，一个把 SQL 写坏的变异体因此被当成「没抓到」排查了半天。
    const firstErr = lines.find((l) => /Error|error TS|SyntaxError/.test(l))
    console.log(`✗ ${c.name} → 测试崩了/没命中 ${c.expect}（变异体本身写坏了？）：${(firstErr ?? failedLine ?? '').trim().slice(0, 100)}`)
    bad++
  } else {
    console.log(`✗ ${c.name} → 没变红（测试全过）`)
    bad++
  }
}

console.log(`\n${good} mutated-as-expected, ${bad} not-caught`)
if (bad) process.exit(1)
