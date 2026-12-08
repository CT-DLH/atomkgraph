// 工具目录（单一事实来源）：MCP 与侧边对话共用同一份「名称 + 描述 + Schema + 处理器」。
//
// 背景：R50 把 63 个「一动作一工具」合并成 12 个 action 派发工具后，只有 MCP 拿到了合并结果，
// 侧边对话仍是 8 个自造扁平工具——连 visualizations 参数都看不见，模型想传也无从传起。
// 现在两边都从 createToolCatalog(api) 取工具，定义只有一处，漂移在结构上不可能发生。
//
// 处理器不直连数据库：全部经注入的 api（HTTP 客户端）打 server 的既有路由，
// 校验、历史版本、md_check、向量索引与手工录入是同一条路径。

import { readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute } from 'node:path'
import type { Api } from './api.js'
import type { ToolDef } from './types.js'

/** 工具目录：legacy = 原始 64 个（规格自检用），tools = 对外 12 个 action 派发工具。 */
export interface ToolCatalog {
  legacy: ToolDef[]
  tools: ToolDef[]
}

export interface MergedToolSpec {
  name: string
  description: string
  /** action 名 → LEGACY_TOOLS 里的工具名。 */
  actions: Record<string, string>
  /**
   * 该工具有没有会落库的动作。侧边对话前端据此在工具卡上标「写操作」；
   * MCP 端不用（它的调用方本来就是能改库的 AI 客户端）。
   */
  write?: boolean
}

/**
 * 装配工具目录。传什么传输就走什么路径：
 * MCP 传 fetch 传输，侧边对话传 server 的 app.inject 传输——工具面完全一致。
 */
export function createToolCatalog(api: Api): ToolCatalog {
  const str = (desc: string) => ({ type: 'string', description: desc })

  /**
   * R26：`content_file` 参数——传本地 Markdown 文件路径，MCP 进程（就在用户机器上）
   * 直接读文件当正文，绕开两个实测折磨：
   * ① JSONL 参数里每个 `\sqrt` 都要写成 `\\sqrt`，又长又易错；
   * ② 长字符串偶发被桥接层丢弃（本仓已实测排除自身，但上游不可控）。
   *
   * 护栏全部设计成**显式报错**而不是静默降级——静默降级会把「没读到的正文」
   * 当成「用户就想建个空节点」，那是很难发现的数据问题：
   * - 必须**绝对路径**（相对路径会随 MCP 进程 CWD 漂移，去年就被这个坑过）
   * - 只收 `.md` / `.markdown` / `.txt`（其余扩展名大概率传错了）
   * - 上限 1 MB（超过更可能是误传了整个目录或二进制）
   * - 与 `content` 同时给出 → 报错（宁肯二选一，不静默挑一个）
   * 处理后从参数里删掉 `content_file`，后端永远看不到这个虚拟字段。
   */
  const CONTENT_FILE_EXTS = new Set(['.md', '.markdown', '.txt'])
  const CONTENT_FILE_MAX_BYTES = 1024 * 1024

  function resolveContentFile(a: Record<string, unknown>): void {
    const raw = a.content_file
    if (raw === undefined) return
    delete a.content_file
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error('content_file 必须是非空字符串（本地 .md/.txt 文件的绝对路径）')
    }
    if ('content' in a) {
      throw new Error('content 与 content_file 同时给出了——请二选一（都以谁为准无法判断，宁肯报错）')
    }
    const p = raw.trim()
    if (!isAbsolute(p)) {
      // Windows 上 `isAbsolute('/tmp/x.md')` 是 false（要带盘符）——Git Bash 用户
      // 和模型都容易写出这种路径。错误里直接给出本 OS 的合法示例，别让人猜。
      const example =
        process.platform === 'win32' ? 'D:\\\\notes\\\\chapter.md' : '/home/you/notes/chapter.md'
      throw new Error(
        `content_file 必须是绝对路径（收到「${p}」）。本机示例：${example}` +
          (process.platform === 'win32' ? '（Windows 路径要带盘符，如 C:\\\\Users\\\\…）' : ''),
      )
    }
    const ext = extname(p).toLowerCase()
    if (!CONTENT_FILE_EXTS.has(ext)) {
      throw new Error(
        `content_file 只支持 ${[...CONTENT_FILE_EXTS].join(' / ')}（收到「${ext || '无扩展名'}」）`,
      )
    }
    let size: number
    try {
      const st = statSync(p)
      if (!st.isFile()) throw new Error(`content_file 指向的不是普通文件：${p}`)
      size = st.size
    } catch (e) {
      throw new Error(`content_file 读取失败：${p}（${(e as Error).message}）`)
    }
    if (size > CONTENT_FILE_MAX_BYTES) {
      throw new Error(
        `content_file 超过 1 MB 上限（实际 ${(size / 1024 / 1024).toFixed(2)} MB）：${p}。` +
          '大文件更可能是误传，请拆成多个知识点',
      )
    }
    try {
      a.content = readFileSync(p, 'utf8')
    } catch (e) {
      throw new Error(`content_file 读取失败：${p}（${(e as Error).message}）`)
    }
  }

  /** `content_file` 的 schema 片段（create / update 两处描述必须字字一致）。 */
  const contentFileField = {
    type: 'string',
    description:
      '本地 Markdown 文件的**绝对路径**（.md/.markdown/.txt，上限 1 MB）。MCP 进程会直接读该文件当正文，' +
      '彻底绕开 JSON 转义（`\\sqrt` 不用再写成 `\\\\sqrt`）与长字符串被桥接层丢弃的问题。' +
      '与 `content` **二选一**，同时给出会报错。',
  }

  /**
   * R53：`visualization_file` 参数——传本地 HTML 文件的**绝对路径**，
   * MCP 进程（就在用户机器上）直接读它当作一条交互可视化。
   *
   * 与 `content_file` 同一个动机：一份交互演示动辄几十 KB 的内联 `<style>/<script>`，
   * 塞进 JSON 参数既要转义、又可能被桥接层丢弃。护栏同样**全部显式报错**、不静默降级：
   * - 必须绝对路径（相对路径随 MCP 进程 CWD 漂移）；
   * - 只收 `.html` / `.htm`（其余扩展名大概率传错了）；
   * - 上限 256 KB（与 shared 的单条可视化上限一致——超了会被服务端整条丢弃，
   *   与其让用户看到「写进去了却没显示」，不如在这里就报错）；
   * - 与 `visualizations` 同时给出 → 报错（宁肯二选一，不静默挑一个）。
   * 处理后从参数里删掉 `visualization_file`，后端永远看不到这个虚拟字段。
   */
  const VISUALIZATION_FILE_EXTS = new Set(['.html', '.htm'])
  const VISUALIZATION_FILE_MAX_BYTES = 256 * 1024

  function resolveVisualizationFile(a: Record<string, unknown>): void {
    const raw = a.visualization_file
    if (raw === undefined) return
    delete a.visualization_file
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error('visualization_file 必须是非空字符串（本地 .html 文件的绝对路径）')
    }
    if ('visualizations' in a) {
      throw new Error(
        'visualizations 与 visualization_file 同时给出了——请二选一（以谁为准无法判断，宁肯报错）',
      )
    }
    const p = raw.trim()
    if (!isAbsolute(p)) {
      const example =
        process.platform === 'win32' ? 'D:\\\\viz\\\\demo.html' : '/home/you/viz/demo.html'
      throw new Error(
        `visualization_file 必须是绝对路径（收到「${p}」）。本机示例：${example}` +
          (process.platform === 'win32' ? '（Windows 路径要带盘符，如 D:\\\\…）' : ''),
      )
    }
    const ext = extname(p).toLowerCase()
    if (!VISUALIZATION_FILE_EXTS.has(ext)) {
      throw new Error(
        `visualization_file 只支持 ${[...VISUALIZATION_FILE_EXTS].join(' / ')}（收到「${ext || '无扩展名'}」）`,
      )
    }
    let size: number
    try {
      const st = statSync(p)
      if (!st.isFile()) throw new Error(`visualization_file 指向的不是普通文件：${p}`)
      size = st.size
    } catch (e) {
      throw new Error(`visualization_file 读取失败：${p}（${(e as Error).message}）`)
    }
    if (size > VISUALIZATION_FILE_MAX_BYTES) {
      throw new Error(
        `visualization_file 超过 256 KB 上限（实际 ${(size / 1024).toFixed(1)} KB）：${p}。` +
          '交互件应当自包含且精简，过大的文件更可能是整个构建产物或内嵌了 base64 大图',
      )
    }
    let html: string
    try {
      html = readFileSync(p, 'utf8')
    } catch (e) {
      throw new Error(`visualization_file 读取失败：${p}（${(e as Error).message}）`)
    }
    // 标题默认取文件名（去扩展名）：比空标题有用，用户之后仍可改。
    const base = p.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')
    a.visualizations = [{ title: base, html }]
  }

  /** `visualization_file` 的 schema 片段（create / update 两处描述必须字字一致）。 */
  const visualizationFileField = {
    type: 'string',
    description:
      '本地 HTML 文件的**绝对路径**（.html/.htm，上限 256 KB）。MCP 进程会直接读该文件当作**一条**交互可视化，' +
      '彻底绕开 JSON 转义与长字符串被桥接层丢弃的问题；标题默认取文件名。' +
      '与 `visualizations` **二选一**，同时给出会报错。',
  }

  /**
   * R55：正文三件套的 schema 片段（知识点 / 题目共用）。
   *
   * 抽成常量与 `referencesField` 同一个理由：`akg_update_knowledge` /
   * `akg_update_question` 对同一字段的说法必须字字一致，否则模型会以为两处语义不同。
   */
  const contentAppendField = {
    type: 'string',
    description:
      '往正文**末尾追加**一段（自动用空行分隔）。最常用的「补充 XXX」用它，不必把整篇 content 重发一遍。与 content / content_search_replace 互斥',
  }

  /** `content_search_replace` 的 schema 片段（知识点 / 题目共用）。 */
  const contentSearchReplaceField = {
    type: 'object',
    description:
      '正文**外科手术式**替换：{ "old": "要改的原文片段", "new": "替换成", "all": true }。' +
      'old 必须精确匹配（含空白标点），找不到会 400（不会静默不动）；all 默认 true（换全部），false 只换第一处',
    properties: {
      old: { type: 'string', description: '要被替换的原文片段（非空，精确匹配）' },
      new: { type: 'string', description: '替换成的文本（清空传 ""）' },
      all: { type: 'boolean', description: '是否替换全部出现处，默认 true' },
    },
    required: ['old', 'new'],
  }

  /**
   * R55：数组条目 search_replace 的 schema 片段（题目的选项 / 多解 / 小问共用）。
   *
   * 用工厂而不是三份内联：三处的结构一模一样，只有「主体名」和「键的说法」不同，
   * 工厂能保证使用者看到的措辞不会各自漂移。
   */
  function itemSearchReplaceField(subject: string, keyHint: string) {
    return {
      type: 'object',
      description:
        `对**某一条**${subject}（按 ${keyHint}）做外科手术式替换：{ "id": "...", "old": "...", "new": "...", "all": true }。` +
        '改一条不必把整组重发；id 不存在会 400，old 找不到也会 400，绝不静默不动。' +
        '与整体替换该数组互斥（同时给会 400）',
      properties: {
        id: { type: 'string', description: `${keyHint}（必填）` },
        old: { type: 'string', description: '要被替换的原文片段（非空，精确匹配）' },
        new: { type: 'string', description: '替换成的文本（清空传 ""）' },
        all: { type: 'boolean', description: '是否替换全部出现处，默认 true' },
      },
      required: ['id', 'old', 'new'],
    }
  }

  /** R55：数组条目 remove 的 schema 片段。 */
  function itemRemoveField(subject: string, keyHint: string) {
    return {
      type: 'object',
      description:
        `按 ${keyHint} 删掉**一条**${subject}：{ "id": "..." }。其余原样不动；id 不存在会 400。` +
        '与整体替换该数组互斥（同时给会 400）',
      properties: { id: { type: 'string', description: `${keyHint}（必填）` } },
      required: ['id'],
    }
  }

  /**
   * 难度系数的 schema 片段。
   *
   * R22 起语义变更：不再是「等级 1-5」，而是 **得分期望比例**（0-1，越大越简单）。
   * 抽成常量供知识点/题目两侧复用——四处描述一旦漂移，模型对同一字段的理解就会不一致。
   */
  const difficultyField = {
    type: 'number',
    description:
      '难度系数 0-1：**得分期望比例，越大越简单**（0.9=送分题，0.3=难题，0=完全不会，1=必会）。' +
      '省略则默认 0.6。',
  }

  /**
   * R25 参考文献字段（知识点）。
   *
   * 一个常量而不是两处内联描述：`akg_create_knowledge` / `akg_update_knowledge`
   * 对这个字段的说法必须字字一致，否则模型会以为两处语义不同（同 difficultyField 的理由）。
   */
  const referencesField = {
    type: 'array',
    items: { type: 'string' },
    description:
      '参考文献 / 引用来源（**每条一项**，如「《高等数学》同济七版 §3.2 P112」）。' +
      '这一节会**附在正文最后展示**（独立于 content 存储，改它不会动正文与 content_hash）。\n' +
      '录入很随意，服务端会自动收拾：① 每项**不要带 `1.` `-` `[1]` 这类列表标记**（渲染时会统一编号）；' +
      '② 允许 Markdown（`[书名](https://…)` 会渲染成链接）；③ 直接塞一整段多行文本也能用；' +
      '④ 重复项会被自动去重；⑤ 传 `[]` 表示清空。',
  }

  /**
   * R53 交互可视化字段（知识点）。
   *
   * 与 `referencesField` 同一个理由抽成常量：`akg_create_knowledge` /
   * `akg_update_knowledge` 对这个字段的说法必须字字一致。
   *
   * 描述里最要紧的是**讲清承载方式与安全边界**：整份 HTML 会被塞进带 `sandbox`
   * 的 `<iframe srcdoc>`，一切外部请求都被 CSP 拦掉。不写清这一点，模型很容易
   * 生成一份引用 CDN / 外链图片的演示，结果在页面里静默白屏（请求全被挡，控制台才看得到）。
   */
  const visualizationsField = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: str('稳定标识（用于切节点时强制重挂载）；省略则自动补 `viz-1` `viz-2`…'),
        title: str('标题，显示在可视化块上方；可为空串'),
        html: str(
          '**自包含**的完整 HTML 源码（推荐就是一份 `<!DOCTYPE html>…`）。' +
            '样式与脚本必须**内联**——页面用 `<iframe sandbox srcdoc>` 承载它，' +
            '一切外部请求（CDN / 外链图片 / 字体 / fetch）都会被 CSP 拦截。' +
            '需要图片/字体时用 `data:`（大图会让 HTML 迅速超过 256 KB 上限）。',
        ),
        height: {
          type: 'number',
          description:
            '期望高度（像素）。省略则前端按 16:9 容器比例撑开。' +
            '多数交互件自带 `min-height:100vh`、内部自滚，不必按内容撑高。',
        },
        description: str('一句话说明（这条可视化演示什么），显示在标题旁；可为空串'),
      },
      required: ['html'],
    },
    description:
      '知识点详情页正文**下方**的交互可视化（整体替换：传完整数组即覆盖，传 `[]` 清空）。\n' +
      '每条是一份**自包含 HTML**（`{ id?, title?, html, height?, description? }`），在沙箱 iframe 里运行、可交互。\n' +
      '⚠ **必须完全自包含**：CSS 与 JS 内联，不要引用任何 CDN / 外链图片 / 外部字体——' +
      '沙箱 CSP 会拦掉一切外部请求（`default-src \'none\'`），引用了就会静默白屏。\n' +
      '· 图片用 `data:` URL；字体也用 `data:`；不要用 `fetch` / `XMLHttpRequest`（connect-src 也是 none）。\n' +
      '· 单个可视化 ≤ 256 KB、每个知识点 ≤ 5 条，超限的条目会被**整条丢弃**（不截断）。\n' +
      '· 长 HTML 更推荐用 `visualization_file` 传本地 `.html` 绝对路径，由 MCP 进程直接读文件，' +
      '绕开 JSON 转义与长字符串被桥接层丢弃的两大折磨。\n' +
      '· 改它**不会**动正文与 `content_hash`（与 `references` 一样是独立字段）。',
  }

  /**
   * R29 一题多问字段（题目）。
   *
   * 与 `referencesField` 同理抽成常量：create / update 两处说法必须字字一致。
   * 描述里最要紧的是**把「多问」与「多解」划清**——这是本轮要解决的痛点：
   * 从前只能把第 (1) 问塞进 `analyses`，于是 title 写着「解法一」、内容其实是第一问。
   */
  const subQuestionsField = {
    type: 'array',
    description:
      '一题多问的各小问（**整体替换**：传完整数组即覆盖，传 `[]` 清空）。\n' +
      '⚠ **和 `analyses`（一题多解）是两回事，不要混**：\n' +
      '· 一题多**解** = 同一个问题、多种解法（答案相同）→ 用 `analyses`；\n' +
      '· 一题多**问** = 同一个题干、多个小问（答案不同）→ 用本字段。\n' +
      '用小问时：`content` **只放公共题干**（如「已知 f(x)=x²-2x，完成下列各问」），\n' +
      '**不要把 (1)(2) 各问写进 content**；每项只填**本问的提问**，**不要重复母题题干**。\n' +
      '每项 `{ label, content, type?, options?, answer?, score?, analysis?, analyses? }`：\n' +
      '· `label` 如 `(1)` / `①` / `第一问`，可省略（前端按顺序补 (1)(2)…）；\n' +
      '· `content` 必填（本问的提问）；\n' +
      '· `answer` / `analysis` 分别是**本问**的答案与解析——这正是「解析直接对应每个小题」的关键；\n' +
      '· 本问若也是选择题，给 `options`（每项不带 `A.` 前缀）与 `type`；\n' +
      '· 本问若本身有多种解法，可嵌 `analyses: [{ title, content }]`。\n' +
      '**不会**从 content 里自动拆小问（题干里的 `(1)` 可能只是普通编号，自动拆会误伤）。\n' +
      '--- 判分（R41）---\n' +
      '**客观小题会自动判分**（条件是：不是 `short` 且有 `answer`）；主观小问（`short` 或无 `answer`）\n' +
      '**只展示不判分**，也不参与得分计算。\n' +
      '· `score` 是本问分值，可逐问写（如 `score: 5`）；省略则由母题 `full_score` 按小问数均分；\n' +
      '  母题也没写 → 每题 1 分（等价于各小问等权）。\n' +
      '· 整题对错按**得分率 ≥ 0.6** 判定（错一个小问不致命），不是要求全对。\n' +
      '· 作答格式：`{ "(1)": "-1", "(2)": "2x-2" }`（键 = 各小问的 `label`）。',
    items: {
      type: 'object',
      properties: {
        label: str('本问标号，如 `(1)` / `①` / `第一问`；可省略（省略则前端按顺序编号）'),
        content: str('本问的提问内容（必填）。**不要重复母题题干**——公共条件已在母题 content 里'),
        type: {
          type: 'string',
          enum: ['judge', 'single', 'multiple', 'short'],
          description: '本问题型；省略则不声明（只影响是否显示选项按钮）。一般简答/计算用 short 或直接省略',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: '本问的选择题选项，每项只填内容、不带 `A.` 前缀；非选择题省略',
        },
        answer: str('**本问**的答案（如 `-1`、`2x-2`、`A`）'),
        score: {
          type: 'number',
          description:
            '**本问**分值（R41），如 `5`。省略则由母题 `full_score` 按小问数均分；母题也没写则每题 1 分。' +
            '只接受正数（0 / 负数会被丢弃）。**主观小问（short 或无 answer）不计分**，写了也不参与折算',
        },
        analysis: str('**本问**的解析（Markdown + 可含 LaTeX）'),
        analyses: {
          type: 'array',
          description: '本问自身的一题多解（可选）；每项 { title, content }',
          items: {
            type: 'object',
            properties: {
              title: str('解法名，可空'),
              content: str('解法正文'),
            },
            required: ['content'],
          },
        },
      },
      required: ['content'],
    },
  }

  /**
   * R41：母题满分（一题多问判分用）。
   *
   * 抽成常量与 `subQuestionsField` 同一个理由：create / update 两处说法必须字字一致，
   * 否则模型会以为两处语义不同。描述里最要紧的是**说清它与 `difficulty` 不是一个维度**——
   * `difficulty` 是「得分期望比例 0-1」，这个是「这道大题共多少分」，二者极易被混用。
   */
  const fullScoreField = {
    type: 'number',
    description:
      '母题满分（R41），**只在一题多问（有 sub_questions）时参与判分**——给没写 `score` 的小问做均分。\n' +
      '· 省略 / `0` = 未声明 → 各小问按 **1 分**等权；\n' +
      '· 如 `full_score: 10` 且 3 个小问都没写 `score` → 每问 10/3 分；\n' +
      '· 小问自己写了 `score` 就以小问的为准（本字段只作展示口径）。\n' +
      '⚠ **不是 `difficulty`**：那个是「得分期望比例 0-1」，这个是「这道大题共多少分」。\n' +
      '单问题（无 sub_questions）不需要本字段。',
  }

  /**
   * R28：写入类工具返回的 Markdown/LaTeX 渲染体检（`md_check`）。
   *
   * 一个常量而不是四处内联：知识点 create/update、题目 create/update 都要说同一件事，
   * 说法一旦漂移，模型对同一字段的理解就会不一致（同 referencesField 的理由）。
   */
  const mdCheckDoc =
    '**写完会回一份渲染体检 `md_check`（R28）**：{ ok, errors[], warnings[], stats }。\n' +
    '· `errors`：这段正文在页面上**一定会渲染坏**——公式 KaTeX 语法错、公式块/代码围栏没闭合。' +
    '每条带 `field`（哪个字段）、`line`（行号）、`message`（含 KaTeX 原始报错）、`source`（出错片段）；\n' +
    '· `warnings`：**可能是笔误**——孤立的 `$`、`$5 和 $6` 被误当成公式、`$$` 前后缺空行；\n' +
    '· `stats`：识别到多少公式（行内/块级）、多少代码围栏，便于确认「确实检查了」。\n' +
    '`ok=false` 时请按 `line` 改好正文再 update 一次，**不要忽略**——它对应的就是用户打开页面看到的红色报错或原样吐出的 `$$`。' +
    '代码块里的 `$` 不算公式（与页面渲染一致）。'

  // ---------------------------------------------------------------------------
  // 上下文友好的文本渲染
  // 为什么不用 JSON：树形结构里 JSON 的键名（`"knowledge_id"`、`"children"`…）
  // 与缩进空白会重复上千次，通常比数据本身还大。缩进文本用「层级前缀 + 名称」
  // 表达同样的信息，体积约为 JSON 的 1/3～1/5。
  // ---------------------------------------------------------------------------

  /** 单个节点的尾注：标签 / 未归档 / 计数 / 截断提示。 */
  function outlineSuffix(n: {
    child_count: number
    is_orphan?: true
    tags?: string[]
    truncated?: true
  }): string {
    const parts: string[] = []
    if (n.tags && n.tags.length > 0) parts.push(`#${n.tags.join(' #')}`)
    if (n.is_orphan) parts.push('[未归档]')
    if (n.truncated) parts.push('…')
    return parts.length > 0 ? `  ${parts.join(' ')}` : ''
  }

  /**
   * 渲染骨架树为缩进文本。
   *
   * 例：
   * ```
   * 数学  #数学 (7)
   *   级数  (3)
   *     正项级数
   *     幂级数
   * ```
   * 叶子节点不重复标注子节点数（0 是默认值，省字符）；非叶子标出总数，
   * 让调用方知道「下面还有多少、是不是被截断了」。
   */
  /** 树节点（递归）。用具名类型而非内联嵌套，否则子层只能写成 unknown[]，递归下降时类型丢失。 */
  interface OutlineNode {
    id: string
    title: string
    child_count: number
    is_orphan?: true
    tags?: string[]
    truncated?: true
    children?: OutlineNode[]
  }

  function renderOutlineText(o: {
    roots: OutlineNode[]
    total_nodes: number
    returned_nodes: number
    /** 请求里给的 root_id（用于区分「库是空的」与「你给的 root_id 不存在」） */
    rootId?: string
    /** 真实可用的根节点（root_id 落空时回给模型，避免它编一个） */
    availableRoots?: Array<{ id: string; title: string }>
  }): string {
    if (o.roots.length === 0) {
      // 这条兜底文案原先只有一句「（知识图谱为空，或 root_id 不存在）」——
      // 实测它把模型带沟里了：库里有 994 个节点，模型传了编造的 root_id="__math__"，
      // 拿到这句后以为「图谱是空的」，于是停止下钻。两件事必须分开说，并且给可用 id。
      if (o.rootId) {
        const avail =
          o.availableRoots && o.availableRoots.length > 0
            ? `\n可用根节点：${o.availableRoots.map((r) => `${r.title}=${r.id}`).join('、')}`
            : ''
        return (
          `root_id「${o.rootId}」不存在（知识图谱本身有 ${o.total_nodes} 个节点，不是空的）。` +
          `${avail}\n提示：root_id 必须是真实节点 id（形如 kn_xxx），不能自造；` +
          '也可以省略 root_id 从顶层看起，或用 filter 按标题关键词过滤。'
        )
      }
      return '（知识图谱为空：当前没有任何知识点）'
    }
    const lines: string[] = []
    const walk = (
      nodes: NonNullable<typeof o.roots[number]['children']>,
      depth: number,
    ): void => {
      const pad = '  '.repeat(depth)
      for (const n of nodes) {
        const count = n.child_count > 0 ? ` (${n.child_count})` : ''
        lines.push(`${pad}${n.title}${count}${outlineSuffix(n)}`)
        if (n.children) walk(n.children, depth + 1)
      }
    }
    walk(o.roots, 0)
    const footer =
      o.returned_nodes < o.total_nodes
        ? `\n\n共 ${o.total_nodes} 个知识点，本次返回 ${o.returned_nodes} 个。` +
          `如需更多：调大 depth / children，或用 filter 定位特定主题。`
        : `\n\n共 ${o.total_nodes} 个知识点，已全部列出。`
    return lines.join('\n') + footer
  }

  /** 渲染扁平骨架列表为文本（一行一个知识点）。 */
  function renderBriefText(
    list: Array<{
      id: string
      title: string
      parent_id: string | null
      is_orphan: boolean
      tags: string[]
      content_length: number
    }>,
  ): string {
    if (list.length === 0) return '（知识图谱为空）'
    const lines = list.map((k) => {
      const tags = k.tags.length > 0 ? ` #${k.tags.join(' #')}` : ''
      const mark = k.is_orphan ? ' [未归档]' : ''
      const body = k.content_length === 0 ? ' [无讲解]' : ''
      return `${k.title}${tags}${mark}${body}  ${k.id}`
    })
    return `${lines.join('\n')}\n\n共 ${list.length} 个知识点。id 用于 akg_knowledge_detail / akg_update_knowledge。`
  }

  /**
   * 工具清单（原始粒度）：每个工具就是对 HTTP API 的一层薄封装。
   *
   * R50 起不直接注册：对外暴露的是文件末尾按资源合并后的 action 派发工具（`TOOLS`）。
   * 这里保留原始定义，合并层只套一层 action 派发，描述与行为都不必重复维护。
   */
  const LEGACY_TOOLS: ToolDef[] = [
    {
      name: 'akg_health',
      description:
        '检查 AtomKGraph 后端服务是否可用。' +
        '（本工具无必填参数，调用时请显式传空对象 {} —— 部分桥接层对完全没有参数块的工具调用会漏收。）',
      inputSchema: {
        type: 'object',
        properties: {
          verbose: {
            type: 'boolean',
            description: '可选：额外回报知识点总数等运行期信息（默认只回 {ok:true}）',
          },
        },
        required: [],
      },
      handler: async (a) => {
        const base = await api.health()
        if (!a.verbose) return base
        const brief = await api.knowledgeBrief().catch(() => [])
        return { ...base, knowledge_count: Array.isArray(brief) ? brief.length : null }
      },
    },
    {
      name: 'akg_create_knowledge',
      description:
        '创建原子知识点（自动分配图谱固定坐标）。parent_id 为空表示顶级节点；' +
        'is_orphan=true 表示先存为「未归档」孤立点（渐进式建树，不必立刻决定父节点）。\n' +
        '**R26：同父同名会软提示**——返回里带 `duplicate_warning`（含既有节点的 id），' +
        '节点照样创建；想补充内容而非新建，就改成 update 那个既有节点。\n' +
        '写入类工具通用：response_mode="minimal" 时只回 {ok, knowledge_id, title, changed_fields}，' +
        '不回灌正文（content 大时省上下文）。\n' +
        mdCheckDoc,
      inputSchema: {
        type: 'object',
        properties: {
          title: str('知识点名称（必填）'),
          content: str('详细讲解内容（Markdown）。长文建议改用 content_file 传本地文件路径，绕开转义'),
          content_file: contentFileField,
          parent_id: str('父节点 ID，省略则为顶级'),
          is_orphan: {
            type: 'boolean',
            description: 'true = 存为未归档孤立点（进入未归档岛，后续可归位）；默认 false',
          },
          tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组' },
          knowledge_type: {
            type: 'string',
            enum: ['mechanism', 'derivation', 'fact', 'argument', 'skill'],
            description:
              '知识形态，**只接受这 5 个值**（mechanism 机制 / derivation 推导 / fact 事实 / ' +
              'argument 论述 / skill 技能）。省略则默认 fact。传其它值（如 concept/theorem）会返回 400。',
          },
          difficulty: difficultyField,
          weight: { type: 'number', description: '权重（参与进度聚合）' },
          sort_order: {
            type: 'number',
            description:
              '兄弟节点间的显示顺序（小的在前）。省略时自动取「同父节点当前最大值 + 10」' +
              '（稀疏约定 10/20/30…，方便之后往中间插）。',
          },
          copy_from: str(
            '从既有知识点继承**学习状态**（repetitions / ease_factor / interval_days / read_count 等），' +
              '用于「重建节点」时保住复习进度。同时继承本次未显式指定的 difficulty / knowledge_type / tag_ids。' +
              '节点不存在时静默降级为不继承',
          ),
          references: referencesField,
          visualizations: visualizationsField,
          visualization_file: visualizationFileField,
          response_mode: {
            type: 'string',
            enum: ['full', 'minimal'],
            description:
              '默认 full（回完整对象）；minimal 只回 {ok, knowledge_id, title, changed_fields, ' +
              'content_hash, content_length}（**始终带回 content_hash**，便于写完自检）。',
          },
        },
        required: ['title'],
      },
      handler: async (a) => {
        resolveContentFile(a)
        resolveVisualizationFile(a)
        const { response_mode, ...payload } = a
        const r = await api.createKnowledge(payload)
        return response_mode === 'minimal'
          ? {
              ok: true,
              knowledge_id: r.knowledge_id,
              title: r.title,
              changed_fields: Object.keys(payload),
              content_hash: r.content_hash,
              content_length: typeof r.content === 'string' ? r.content.length : undefined,
              // R28：minimal 也不能省——这是「渲染有没有坏」的唯一反馈口
              md_check: r.md_check,
            }
          : r
      },
    },
    {
      name: 'akg_import_knowledge',
      description:
        '导入拆解（模块1）：把 Markdown/文本交给 AI 拆解为原子知识点树并入库。单次上限 200 个原子点。\n' +
        'R28：返回里 `md_errors` 是这批正文中 Markdown/LaTeX 渲染错误的总条数，' +
        '`md_issue_ids` 是有问题的节点 id（最多 20 个）；0 表示全部能正常渲染。' +
        '有值时用 akg_knowledge_detail 取那个节点、按 `md_check` 的 line 修。',
      inputSchema: {
        type: 'object',
        properties: {
          text: str('待拆解的教材/主题文本（必填）'),
          parent_id: str('可选，挂到已有父节点下'),
          tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组' },
          source: { type: 'string', enum: ['import', 'dialog'], description: '来源标记，默认 import' },
        },
        required: ['text'],
      },
      handler: (a) => api.importKnowledge(a),
    },
    {
      name: 'akg_list_knowledge',
      description:
        '列出未删除的知识点（扁平数组，**含完整讲解正文**）。仅在确实需要全文时使用；' +
        '只想看结构请用 akg_knowledge_tree（不含正文，更省）。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '可选：只返回前 N 条（按创建顺序），用于避免正文刷屏' },
        },
        required: [],
      },
      handler: async (a) => {
        const all = await api.listKnowledge()
        const n = typeof a.limit === 'number' ? Math.max(0, Math.floor(a.limit)) : 0
        return n > 0 && Array.isArray(all) ? all.slice(0, n) : all
      },
    },
    {
      name: 'akg_discover_feed',
      description:
        '发现页 feed（R13）：按时间倒序返回最近入库/最近更新的知识卡片——每条含标题、面包屑路径、清洗后的正文摘要、标签名、' +
        '是否暂存区条目、编辑次数，**不含完整正文**。适合「最近学了什么」「有哪些新知识点」这类浏览场景，' +
        '比 akg_list_knowledge（拉全文）和 akg_knowledge_skeleton（无摘要无排序）都更省。支持分页。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '每页条数，默认 30，上限 100' },
          offset: { type: 'number', description: '偏移量，默认 0（配合 total 做「加载更多」）' },
          sort: { type: 'string', enum: ['recent', 'updated'], description: 'recent=入库时间（默认）/ updated=更新时间' },
          exclude_orphans: { type: 'boolean', description: '是否过滤掉暂存区（未归档）条目，默认 false' },
          excerptChars: { type: 'number', description: '摘要字数，默认 120' },
        },
        required: [],
      },
      handler: (a) =>
        api.knowledgeFeed({
          limit: a.limit as number | undefined,
          offset: a.offset as number | undefined,
          sort: a.sort as string | undefined,
          exclude_orphans: a.exclude_orphans as boolean | undefined,
          excerptChars: a.excerptChars as number | undefined,
        }),
    },
    {
      name: 'akg_knowledge_tree',
      description:
        '浏览知识体系结构（骨架视图）。只返回节点名称/层级/子节点数/标签，不含讲解正文——' +
        '正文请用 akg_knowledge_detail 单独取。默认展开 2 层、每节点最多 20 个子节点，' +
        '可用 depth / children / filter / root_id 逐层下钻。',
      inputSchema: {
        type: 'object',
        properties: {
          root_id: str('可选，从指定节点开始看（默认从顶层根开始）'),
          depth: { type: 'number', description: '展开层数，默认 2；传 0 表示不限深度（慎用）' },
          children: { type: 'number', description: '每个节点最多返回的子节点数，默认 20；0 = 不限' },
          filter: str('可选，标题关键词过滤（大小写不敏感）：只返回标题命中的节点及其祖先链'),
          format: {
            type: 'string',
            enum: ['text', 'json'],
            description: '输出格式，默认 text（更省）；json 便于程序化处理',
          },
        },
        required: [],
      },
      handler: async (a) => {
        const rootId = a.root_id as string | undefined
        const o = await api.knowledgeOutline({
          rootId,
          maxDepth: a.depth as number | undefined,
          maxChildren: a.children as number | undefined,
          filter: a.filter as string | undefined,
        })
        if (a.format === 'json') return o
        // 上游返回体不合规（缺 roots）时不崩溃：报一句能查的话，别把 TypeError 丢给模型
        if (!Array.isArray(o?.roots)) {
          return (
            '（tree 视图返回体异常：缺少 roots 字段。这通常是后端 /api/knowledge/outline ' +
            '没按契约返回——先确认后端在跑、再看服务端日志；改用 skeleton 也能列出全部知识点。）'
          )
        }
        // root_id 落空时补一次「顶层有哪些根」——模型就是因为不知道 id 才编的
        // （日志里它编了个 `__math__`）。多打一次接口，换掉一整轮试错。
        if (rootId && o.roots.length === 0) {
          let availableRoots: Array<{ id: string; title: string }> = []
          try {
            const top = await api.knowledgeOutline({ maxDepth: 1, maxChildren: 1 })
            if (Array.isArray(top?.roots)) {
              availableRoots = top.roots.map((r) => ({ id: r.id, title: r.title }))
            }
          } catch {
            // 补料失败不影响主错误信息
          }
          return renderOutlineText({ ...o, rootId, availableRoots })
        }
        return renderOutlineText(o)
      },
    },
    {
      name: 'akg_knowledge_skeleton',
      description:
        '扁平列出全部知识点的骨架信息（id/标题/父节点/标签/正文长度），用于快速扫描全图谱。' +
        '同样不含讲解正文。要层级结构用 akg_knowledge_tree，要正文用 akg_knowledge_detail。',
      inputSchema: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['text', 'json'], description: '默认 text' },
        },
        required: [],
      },
      handler: async (a) => {
        const list = await api.knowledgeBrief()
        return a.format === 'json' ? list : renderBriefText(list)
      },
    },
    {
      name: 'akg_knowledge_detail',
      description:
        '获取单个知识点详情（含关联关系、标签、**直接子节点的 {id, title}**（R26））。\n' +
        '返回的 `knowledge.content` 是**纯净正文**——' +
        'R25 的 `knowledge.references`（参考文献）是**独立字段**，展示时附在正文最后，' +
        '所以要「读全一篇」请把两者都看上；也**不要**把参考文献写回 content。\n' +
        '想知道「这个节点讲什么 + 下面挂了什么」此前要 detail + tree 两次调用，现在一次就够。\n' +
        'R28：返回里的 `md_check` 是这份正文的 Markdown/LaTeX 渲染体检（ok / errors / warnings / stats）——' +
        '想确认某个节点现在渲染是否正常，读一次就知道，不必先写一遍。',
      inputSchema: {
        type: 'object',
        properties: { knowledge_id: str('知识点 ID') },
        required: ['knowledge_id'],
      },
      handler: (a) => api.knowledgeDetail(a.knowledge_id as string),
    },
    {
      name: 'akg_knowledge_neighborhood',
      description:
        '知识点邻域（详情页小图谱）：一次拿到「祖先链 + 自身 + 一层子节点」。' +
        '回答「这个概念挂在哪个分支下、它下面又挂了什么」最省——比 akg_knowledge_path（只有祖先没有子节点）' +
        '和 akg_knowledge_tree（整棵树）都更聚焦。返回不含正文，孤立点（暂存区）会返回空的 ancestors/children。',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('中心知识点 ID'),
          depth: { type: 'number', description: '向上回溯几层祖先，默认 2，上限 8；0 = 不带祖先' },
          child_limit: { type: 'number', description: '最多返回多少个子节点，默认 20，上限 100' },
        },
        required: ['knowledge_id'],
      },
      handler: (a) =>
        api.knowledgeNeighborhood(a.knowledge_id as string, {
          depth: a.depth as number | undefined,
          childLimit: a.child_limit as number | undefined,
        }),
    },
    {
      name: 'akg_knowledge_path',
      description:
        '从指定知识点向上回溯到根的路径（面包屑）。只返回标题与 id，不含正文。',
      inputSchema: {
        type: 'object',
        properties: { knowledge_id: str('知识点 ID') },
        required: ['knowledge_id'],
      },
      handler: async (a) => {
        const path = (await api.knowledgePath(a.knowledge_id as string)) as Array<{
          knowledge_id: string
          title: string
        }>
        return {
          path: path.map((k) => ({ id: k.knowledge_id, title: k.title })),
          text: path.map((k) => k.title).join(' > '),
        }
      },
    },
    {
      name: 'akg_update_knowledge',
      description:
        '更新知识点字段（PATCH 语义：**只改传入的字段，未传的一律保持原值**）。空串是合法值——`content: ""` 表示清空正文，与「省略 content」不同。\n' +
        '**字段级操作（推荐，替代「读-改-写」）**：\n' +
        '① 标签增量：`tag_ids` + `tag_mode`（`replace`[默认] / `add` 追加 / `remove` 移除）——给已带 [A,B] 的节点加 C 只需 `{tag_ids:["C"], tag_mode:"add"}`，不必先 detail 读出再合并；\n' +
        '② 正文局部编辑：`content_append` 追加一节，或 `content_search_replace:{old,new,all?}` 只改一处——改长文里一个系数不必重发整篇（三者互斥，一次只能给一个；old 找不到会报 400 而不是静默不动）；\n' +
        '③ 精确排序：`before_id` / `after_id` 把本节点插到某兄弟的前/后（自动把兄弟重排为 10/20/30）。\n' +
        '④ 参考文献（R25）：`references` 整体替换（传 `[]` 清空）——给知识点补「出处」用它，不要写进 `content`。\n' +
        '⑤ 可视化编辑（R54，替代「整组重发」）：`visualization_search_replace:{id,old,new,all?}` 只改某一条 html 里的一处；' +
        '`visualization_upsert:{id?,html,title?,height?,description?}` 按 id 新增/替换一条；`visualization_remove:{id}` 按 id 删一条。' +
        '三者与 `visualizations`（整体替换）互斥，一次只能用一个；id 不存在 / old 找不到一律 400，绝不静默不动。\n' +
        '**长正文**：除 `content_append` / `content_search_replace` 外，还可用 `content_file` 传本地 .md 文件路径，' +
        '由 MCP 进程直接读文件入库——绕开 JSON 转义与长字符串被桥接层丢弃的两大折磨。\n' +
        '改 parent_id 等价于移动节点（整棵子树跟随），会校验环路：挂到自己或自己的子孙下会被拒绝（400）。\n' +
        '**写后自检（务必留意）**：若 `content` 写进去了但未真正落库，服务端会返回 **500**（code `CONTENT_WRITE_MISMATCH`）而不是假装成功；' +
        '若本次**没有任何可写字段**（例如 content 在传输途中丢失），会返回 **400**（code `EMPTY_UPDATE`）。' +
        '返回值始终带 `content_hash`，可与你要写的内容比对确认。已知 MCP 桥接层偶发丢弃长字符串参数——超长正文建议改用 `content_append` / `content_search_replace` 分段写入。\n' +
        mdCheckDoc +
        '（`md_check` 只在本次**动了正文**时出现：只改标签/标题/排序时正文没变，不做重复体检。）',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('知识点 ID'),
          title: str('新标题'),
          content: str('新内容（Markdown，整体替换；空串 = 清空）。长文建议改用 content_file 传本地文件路径，绕开转义'),
          content_file: contentFileField,
          parent_id: str(
            '新父节点 ID，或 null 表示移到顶层。整棵子树跟随移动。' +
              '挂到某个父节点下会自动清除 is_orphan（视为已入树）',
          ),
          tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组。单独给时 = **整体替换**（传 [] 即清空）；配合 tag_mode 时按 mode 增/删/替换' },
          tag_mode: {
            type: 'string',
            enum: ['replace', 'add', 'remove'],
            description:
              '标签写入模式，默认 replace。add = 并集（追加，已有的不动）；remove = 差集（移除指定标签）；' +
              '二者都必须同时提供 tag_ids。用于「给已有标签的节点追加一个」而不必先读出来',
          },
          content_append: contentAppendField,
          content_search_replace: contentSearchReplaceField,
          before_id: str('把本节点插到该兄弟节点**之前**（自动重排兄弟为 10/20/30）。与 after_id 二选一'),
          after_id: str('把本节点插到该兄弟节点**之后**（自动重排兄弟为 10/20/30）。与 before_id 二选一'),
          difficulty: difficultyField,
          weight: { type: 'number', description: '权重（参与进度聚合）' },
          sort_order: { type: 'number', description: '兄弟节点间的显示顺序（小的在前）。给了 before_id/after_id 时以锚点为准' },
          knowledge_type: {
            type: 'string',
            enum: ['mechanism', 'derivation', 'fact', 'argument', 'skill'],
            description:
              '知识形态，**只接受这 5 个值**（mechanism 机制 / derivation 推导 / fact 事实 / ' +
              'argument 论述 / skill 技能）。传其它值会返回 400。',
          },
          is_orphan: { type: 'boolean', description: '是否标记为未归档孤立点' },
          references: referencesField,
          visualizations: visualizationsField,
          visualization_file: visualizationFileField,
          visualization_search_replace: itemSearchReplaceField('可视化', '可视化 id'),
          visualization_upsert: {
            type: 'object',
            description:
              '按 id 新增 / 替换**一条**可视化：{ "id": "目标 id（省略=追加）", "html": "...", "title?": "...", "height?": 820, "description?": "..." }。' +
              '命中 id 则替换那一条（只覆盖传入字段，其余保持原值），省略 id 则追加一条新的；其它可视化原样不动。' +
              '与 visualizations（整体替换）互斥；达到条数上限时追加会 400（code VISUALIZATIONS_LIMIT）',
            properties: {
              id: { type: 'string', description: '目标可视化 id；命中则替换，省略/不存在则追加一条' },
              html: { type: 'string', description: '这一条的 HTML 源码（必填，自包含）' },
              title: { type: 'string', description: '标题；省略则沿用原值（新增时为空白）' },
              height: { type: 'number', description: '期望高度（像素）；省略则沿用原值（新增时默认 16:9）' },
              description: { type: 'string', description: '一句话说明；省略则沿用原值（新增时为空白）' },
            },
            required: ['html'],
          },
          visualization_remove: itemRemoveField('可视化', '可视化 id'),
          pos_x: { type: 'number', description: '图谱横坐标（一般交给自动布局，不要手改）' },
          pos_y: { type: 'number', description: '图谱纵坐标（一般交给自动布局，不要手改）' },
          response_mode: {
            type: 'string',
            enum: ['full', 'minimal'],
            description:
              '默认 full（回完整对象，含整篇正文）；minimal 只回 {ok, knowledge_id, changed_fields, ' +
              'content_hash, content_length}，改长文时用它避免正文又被回灌一遍。**始终带回 content_hash**，便于写完自检（见下）',
          },
        },
        required: ['knowledge_id'],
      },
      handler: async (a) => {
        resolveContentFile(a)
        resolveVisualizationFile(a)
        const { knowledge_id, response_mode, ...patch } = a
        const r = await api.updateKnowledge(knowledge_id as string, patch)
        return response_mode === 'minimal'
          ? {
              ok: true,
              knowledge_id,
              changed_fields: Object.keys(patch),
              content_hash: r.content_hash,
              content_length: typeof r.content === 'string' ? r.content.length : undefined,
              // R28：只有本次动了正文才有；minimal 也必须带回来
              md_check: r.md_check,
            }
          : r
      },
    },
    {
      name: 'akg_move_knowledge',
      description:
        '移动知识点到新的父节点下（**整棵子树跟随**，只改一个外键）。' +
        '这是调整树形的首选方式——不要再用「建新节点 → 搬内容 → 删旧节点 → 重连关系」那套，' +
        '那套既慢又会丢复习记录。\n' +
        '**parent_id 三种写法（R26：字段改为可选）**：给 ID = 挂过去；给 `null` = 移到顶层；' +
        '**整个省略 = 父节点不动**，此时配合 `sort_order` / `before_id` / `after_id` 做纯排序——' +
        '只想排序时不必再被迫决定父节点。\n' +
        '非法移动会被拒绝：挂到自己、挂到自己的子孙下（成环）、父节点不存在。',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('要移动的节点 ID'),
          parent_id: str(
            '可选：新父节点 ID；`null` = 移到顶层；**整个字段省略 = 保持当前父节点不动**（只排序/改标记）',
          ),
          sort_order: { type: 'number', description: '可选，排在兄弟中的顺序（小的在前）' },
          before_id: str('可选，插到该兄弟节点**之前**（自动重排兄弟为 10/20/30）。与 after_id 二选一'),
          after_id: str('可选，插到该兄弟节点**之后**（自动重排兄弟为 10/20/30）。与 before_id 二选一'),
          is_orphan: { type: 'boolean', description: '可选，显式指定是否未归档（默认：挂到父节点下则为 false）' },
          response_mode: {
            type: 'string',
            enum: ['full', 'minimal'],
            description: '默认 full（回完整对象，含整篇正文）；minimal 只回 {ok, knowledge_id, parent_id, sort_order, moved_descendants}',
          },
        },
        required: ['knowledge_id'],
      },
      handler: async ({ knowledge_id, ...rest }) => {
        const { response_mode, ...opts } = rest
        // 键**没出现**与显式 null 是两种语义：前者 = 不动父节点，后者 = 移到顶层。
        // 所以这里必须用 `in` 判断，不能靠 `?? null`（那会把省略也变成移顶层）。
        const hasParent = 'parent_id' in opts
        const r = await api.moveKnowledge(knowledge_id as string, {
          ...(hasParent
            ? { parent_id: opts.parent_id === 'null' ? null : (opts.parent_id as string | null) }
            : {}),
          sort_order: opts.sort_order as number | undefined,
          before_id: opts.before_id as string | undefined,
          after_id: opts.after_id as string | undefined,
          is_orphan: opts.is_orphan as boolean | undefined,
        })
        if (response_mode === 'minimal') {
          const k = (r.knowledge ?? {}) as Record<string, unknown>
          return {
            ok: r.ok,
            knowledge_id,
            parent_id: k.parent_id ?? null,
            sort_order: k.sort_order ?? null,
            moved_descendants: r.moved_descendants,
          }
        }
        return r
      },
    },
    {
      name: 'akg_reparent_subtree',
      description:
        '子树整体改挂。两种模式：' +
        'with_self（默认）= 该节点带整棵子树挂到新父节点下（等价 akg_move_knowledge）；' +
        'children_only = 把它的**直接子节点**整体挂到新父节点、它自己原地不动，用于「解散一个中间分类、把下层拍平」。',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('子树根节点 ID'),
          parent_id: str('新父节点 ID；**移到顶层请显式传 null**。字段本身必填'),
          mode: { type: 'string', enum: ['with_self', 'children_only'], description: '默认 with_self' },
        },
        required: ['knowledge_id', 'parent_id'],
      },
      handler: ({ knowledge_id, ...rest }) =>
        api.reparentSubtree(knowledge_id as string, {
          parent_id: rest.parent_id === null || rest.parent_id === 'null' ? null : (rest.parent_id as string),
          mode: rest.mode as 'with_self' | 'children_only' | undefined,
        }),
    },
    {
      name: 'akg_delete_knowledge',
      description:
        '软删除知识点（可追溯、可恢复）。删除会把直接子节点上提到祖父节点（不留孤儿）。' +
        '返回含 reparented_children 与 affected_relations——后者是已失效的关系（仍指向已删节点），' +
        '可用 akg_migrate_relations 接管，或直接带 migrate_relations_to 一次做完「迁关系 + 删旧」。\n' +
        '**删除是不可逆的结构性操作**：不确定会波及什么时，先带 `dry_run: true` 预检——' +
        '返回一模一样的影响面（哪几个子节点会被上提、哪几条关系会失效），但数据库一个字节都不动。' +
        '看清代价后去掉 dry_run 重发才是真删。dry_run 与 migrate_relations_to 互斥。\n' +
        '**挂载题目的节点照常删除**：删除时自动处置题目关联——只挂本节点的题改挂到父节点' +
        '（顶层/父已删则变未关联），还挂别的节点的题只删掉指向本节点的那条边。' +
        '预检与真实删除都会回填 `question_reassign`（含 relinked / unlinked / edge_removed 三类题目 id）。',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('知识点 ID'),
          migrate_relations_to: str('可选：删除前先把该节点的关系迁到这个节点（重建节点时用；与 dry_run 互斥）'),
          dry_run: {
            type: 'boolean',
            description:
              '可选：true = 只预检不删除。返回将上提的子节点与将失效的关系，DB 不做任何改动',
          },
        },
        required: ['knowledge_id'],
      },
      handler: (a) =>
        api.deleteKnowledge(
          a.knowledge_id as string,
          a.migrate_relations_to as string | undefined,
          a.dry_run === true,
        ),
    },
    {
      name: 'akg_split_knowledge',
      description:
        '**把一个正文过长的知识点分裂成多个子节点**（原节点退化为空壳容器）。\n' +
        '典型场景：一个节点里塞了十几个 `##` 小节、正文几千字——既检索不准（整块 embed 语义被平均化），' +
        '也没法分别复习。\n' +
        '**一次可切多刀**：segments 给几段就建几个子节点，全部挂在原节点下，按给定顺序排列。\n' +
        '**每段必须给 title**——分裂出的子节点要有自己的名字（如「一、面积元的两个面孔」），' +
        '否则树里一堆「原节点名(2)」，根本认不出讲什么。\n' +
        '**内容来源三选一**（优先级 content > marker > split_at）：\n' +
        '· marker：原文里某一行的开头，如 `"## 三、展开三个分量"`。**推荐这个**——正文改几个字不会错位；' +
        '命中不到会直接报错，不会静默切错。该段从这一行起、到下一段起点前。\n' +
        '· split_at：字符偏移（0 起）。精确但脆弱，正文一改就偏。\n' +
        '· content：直接给这一段正文，完全由调用方决定切在哪。\n' +
        '**切完后原节点正文清空、变空壳**（标题/标签/知识形态/复习进度/已挂题目/关系全部保留）——' +
        '这正是相比「新建子节点再删旧节点」的核心优势：复习进度不会归零。\n' +
        '**失败即中止**：分割点非法时一个节点都不建。若失败发生在「已建部分子节点」之后，' +
        '返回里会带已建的 children，照着它接着处理，别重复建。\n' +
        '返回 `md_check`（每个子节点一份渲染体检）：切分处可能把公式或代码块拦腰截断，一眼能看出来。\n' +
        '典型用法：先用 akg_knowledge_detail 取正文，数清有哪些 `##` 小节，再据此给 segments。',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('要分裂的知识点 ID（分裂后它变成空壳容器）'),
          segments: {
            type: 'array',
            description:
              '各段（按显示顺序，每段 = 一个新子节点）。每项 {title, marker?, split_at?, content?, knowledge_type?}。' +
              'title 必填；marker / split_at / content 三选一给内容来源。',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '新子节点标题（必填）' },
                marker: {
                  type: 'string',
                  description:
                    '内容起点：原文里某一行的开头（如 "## 三、展开三个分量"）。推荐用这个，正文微调不会错位',
                },
                split_at: {
                  type: 'number',
                  description: '内容起点：字符偏移（0 起）。精确但脆弱，正文一改就偏',
                },
                content: {
                  type: 'string',
                  description: '直接给这一段正文（最精确，完全由你决定边界）',
                },
                knowledge_type: {
                  type: 'string',
                  enum: ['mechanism', 'derivation', 'fact', 'argument', 'skill'],
                  description: '本段子节点的知识形态；省略则继承原节点',
                },
              },
              required: ['title'],
            },
          },
          response_mode: {
            type: 'string',
            enum: ['full', 'minimal'],
            description:
              '默认 full（回完整对象，含各子节点 md_check）；' +
              'minimal 只回 {ok, parent_id, children:[{knowledge_id,title}], moved_chars}（子节点多时省上下文）',
          },
        },
        required: ['knowledge_id', 'segments'],
      },
      handler: async (a) => {
        const { response_mode, knowledge_id, segments } = a
        const r = await api.splitKnowledge(knowledge_id as string, {
          segments: segments as never,
        })
        if (response_mode !== 'minimal') return r
        const children = (r.children as Array<Record<string, unknown>> | undefined) ?? []
        return {
          ok: r.ok,
          parent_id: (r.parent as Record<string, unknown> | undefined)?.knowledge_id ?? knowledge_id,
          children: children.map((c) => ({ knowledge_id: c.knowledge_id, title: c.title })),
          moved_chars: r.moved_chars,
          leftover_chars: r.leftover_chars,
        }
      },
    },
    {
      name: 'akg_batch',
      description:
        '批量执行多个操作，**逐项返回结果**（不再是「发 9 个只回 1 个」）。' +
        '串行执行，天然避开并发送请求撞 SQLite 写锁导致的随机失败。' +
        '支持 $ref 引用前序步骤的产物：给某步加 "ref": "a"，后续步骤的 id 字段可写 {"$ref": "a"} 或 "$a"，' +
        '执行时替换成上一步新建出的真实 id —— 于是「建 9 个节点 + 连 7 条关系」一个请求写完。' +
        'op 取值（知识点）：create / update / delete / move / reparent_subtree / relation / migrate_relations；' +
        'op 取值（题目）：question_create / question_update / question_delete。' +
        'update op 同样支持字段级操作（tag_mode / content_append / content_search_replace / before_id / after_id），' +
        'move op 支持 before_id / after_id；知识点 create / update 都可带 `references`（参考文献，R25）。' +
        '题目 op 的 `question_id` 同样可写 {"$ref": "..."}，所以「建题 → 挂知识点 → 改题」能串成一条链。\n' +
        '**怎么读返回（R26）**：顶层 `ok` = 全部成功；**部分成功时是 `ok:false` + `partial:true`**，' +
        '此时已成功的项照样落地，别整批重来——看 `succeeded` / `failed` / `skipped` 计数逐项处理。\n' +
        '**省回执**：顶层 `response_mode:"minimal"`（或在单个 op 上写）让成功项只回 {index, op, ok, id}；' +
        '失败项永不裁剪（错误信息是批量场景下唯一的定位手段）。\n' +
        '**渲染体检（R28）**：写入正文的 op 会逐个做 Markdown/LaTeX 检查——顶层 `md_errors` 是全文公式错误总条数，' +
        '**有问题的项**额外带 `md_check`（含 field/line/message/source），全绿的项不挂（几十个 op 每个回一份报告纯属刷屏）。' +
        '`md_errors > 0` 就用单项工具按 line 修，别当成功收工。\n' +
        '默认尽力而为（单条失败不影响后续）；stop_on_error=true 则遇错即停，剩余项标记 skipped。',
      inputSchema: {
        type: 'object',
        properties: {
          ops: {
            type: 'array',
            description:
              '操作数组。知识点项形如 { op, ref?, knowledge_id?, parent_id?, title?, ... }；' +
              '题目项形如 { op:"question_create", ref?, content, question_type?, answer?, analysis?, ' +
              'summary?, sub_questions?, difficulty?, relate_knowledge_ids? } 或 { op:"question_update", question_id, patch }。' +
              '`sub_questions` 是「一题多问」的各小问数组（写法同 akg_create_question，别拿它当一题多解）。' +
              '单个 op 可加 "response_mode":"minimal" 只回 {ok, id}',
            items: { type: 'object' },
          },
          stop_on_error: { type: 'boolean', description: '遇第一条失败即停止（默认 false）' },
          response_mode: {
            type: 'string',
            enum: ['full', 'minimal'],
            description:
              '可选：minimal = 所有成功项只回 {index, op, ok, id}（建大批节点时省上下文）；失败项始终带回完整错误',
          },
        },
        required: ['ops'],
      },
      handler: (a) =>
        api.batchKnowledge({
          ops: a.ops as Record<string, unknown>[],
          stop_on_error: a.stop_on_error as boolean | undefined,
          response_mode: (a.response_mode as 'full' | 'minimal' | undefined) ?? 'full',
        }),
    },
    {
      name: 'akg_answer',
      description: '记录一次答题（grade 0-5），返回新的 SM-2 状态、掌握度与下次复习时间',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('知识点 ID'),
          grade: { type: 'number', description: 'SM-2 评分 0-5（<3 视为答错）' },
          question_id: str('可选，关联题目 ID'),
          duration: { type: 'number', description: '可选，耗时（秒）' },
        },
        required: ['knowledge_id', 'grade'],
      },
      handler: (a) =>
        api.answer(a.knowledge_id as string, {
          grade: a.grade as number,
          questionId: a.question_id as string | undefined,
          duration: a.duration as number | undefined,
        }),
    },
    {
      name: 'akg_due_reviews',
      description: '获取当前到期的复习队列',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'number', description: '最大返回条数，默认 50' } },
        required: [],
      },
      handler: (a) => api.dueReviews(a.limit as number | undefined),
    },
    {
      name: 'akg_complete_review',
      description: '将某条复习项标记为已完成',
      inputSchema: {
        type: 'object',
        properties: { queue_id: str('复习队列项 ID') },
        required: ['queue_id'],
      },
      handler: (a) => api.completeReview(a.queue_id as string),
    },
    {
      name: 'akg_progress',
      description: '获取全部知识点的聚合掌握度（自底向上加权，0-100）' +
        '（无参数，调用时请显式传空对象 {} —— 部分桥接层会漏收完全没有参数块的工具调用。）',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => api.progress(),
    },
    {
      name: 'akg_weak_points',
      description: '列出薄弱知识点（聚合掌握度低于阈值）' +
        '（无参数，调用时请显式传空对象 {} —— 部分桥接层会漏收完全没有参数块的工具调用。）',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => api.weakPoints(),
    },
    {
      name: 'akg_create_tag',
      description: '创建分层标签（parent_tag_id 省略则为顶级）',
      inputSchema: {
        type: 'object',
        properties: {
          name: str('标签名（必填）'),
          parent_tag_id: str('父标签 ID'),
          description: str('标签说明'),
        },
        required: ['name'],
      },
      handler: (a) => api.createTag(a),
    },
    {
      name: 'akg_tag_tree',
      description: '以树形结构返回标签体系' +
        '（无参数，调用时请显式传空对象 {} —— 部分桥接层会漏收完全没有参数块的工具调用。）',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => api.tagTree(),
    },
    {
      name: 'akg_knowledge_revisions',
      description: '获取某知识点的历史版本列表（最近优先，含每版快照）',
      inputSchema: {
        type: 'object',
        properties: { knowledge_id: str('知识点 ID') },
        required: ['knowledge_id'],
      },
      handler: (a) => api.knowledgeRevisions(a.knowledge_id as string),
    },
    {
      name: 'akg_rollback_knowledge',
      description: '把知识点回滚到指定历史版本（回滚前会先存当前状态为新版本）',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('知识点 ID'),
          revision_id: str('目标历史版本 ID'),
        },
        required: ['knowledge_id', 'revision_id'],
      },
      handler: (a) => api.rollbackKnowledge(a.knowledge_id as string, a.revision_id as string),
    },
    {
      name: 'akg_similar_questions',
      description:
        '题库查重（录入前先查）：给定**待录入的题目**，返回库里已有的相似题目候选。\n' +
        '**只给候选，不做判断**——是「重复」「变体」还是「全新」由你（AI）或人来看。\n' +
        '打分是题干 bigram 重合度（Dice 系数），答案完全相同会额外加分（`same_answer`）。\n' +
        '纯本地计算，不需要 embedding / API key。\n' +
        '**建议用法**：调 akg_create_question 之前先跑一次；\n' +
        '  · 高相似 + same_answer → 大概率重复，考虑改用 akg_update_question 补充旧题；\n' +
        '  · 中相似 → 大概率是变体，正常新建即可；\n' +
        '  · 无结果 → 全新题。\n' +
        '注意：题干字面相似 ≠ 同一道题（换个数字就是变体），最终判断请结合答案与解法。',
      inputSchema: {
        type: 'object',
        properties: {
          content: str('待录入的题干（必填）'),
          options: { type: 'array', items: { type: 'string' }, description: '待录入的选项（可选）' },
          answer: str('待录入的答案（可选；与库中某题答案相同时会加分）'),
          exclude_id: str('可选：排除自身 ID（编辑已有题时传，避免自己和自己撞）'),
          limit: { type: 'number', description: '最多返回几条候选，默认 5' },
          min_score: { type: 'number', description: '相似度下限 0-1，默认 0.25（调高更严格）' },
        },
        required: ['content'],
      },
      handler: (a) =>
        api.similarQuestions({
          content: a.content as string,
          options: a.options as string[] | undefined,
          answer: a.answer as string | undefined,
          exclude_id: a.exclude_id as string | undefined,
          limit: a.limit as number | undefined,
          min_score: a.min_score as number | undefined,
        }),
    },
    {
      name: 'akg_create_question',
      description:
        '创建习题并关联一个或多个知识点（多对多）。' +
        '**录入格式约定（务必遵守，否则选项会「对齐不上」）**：\n' +
        '① `content` **只放题干**——选择题的选项**不要**写进题干，更不要用换行把它们塞在题干里；\n' +
        '② 选项放 `options` 数组，**每项只填选项内容、不要带 `A.` 前缀**（写成 `["SIGINT","SIGKILL"]`，' +
        '不是 `["A. SIGINT","B. SIGKILL"]`）；数组顺序即 A/B/C/D…，一般 2-8 个；\n' +
        '③ `answer` 填选项字母：单选 `"A"`，多选 `"ABC"`；判断题填 `"对"`/`"错"`；简答题填参考答案。\n' +
        '**一题多问（大题带 (1)(2) 小问）**：`content` 只放公共题干，各小问放 `sub_questions`，' +
        '每项自带 `answer`/`analysis`——**不要**把第 (1)(2) 问当「解法」塞进 `analyses`（那是「一题多解」）。\n' +
        '服务端会尽力自动纠正（题型别名归一 + 把题干里内嵌的 `A. xxx` 行搬进 options），' +
        '但自动纠正只是兜底，请一开始就按约定写。\n' +
        mdCheckDoc,
      inputSchema: {
        type: 'object',
        properties: {
          content: str('题干（必填）。**只放题目本身**；选择题的选项请放 `options`，不要写在题干里'),
          type: {
            type: 'string',
            enum: ['judge', 'single', 'multiple', 'short'],
            description:
              '题型：`judge` 判断 / `single` 单选 / `multiple` 多选 / `short` 简答·计算（不自动判分）。' +
              '默认 `single`。其它写法（choice / essay / fill_blank…）会被归一，但请直接用这 4 个值',
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            description:
              '选择题选项，**每项只填内容、不带 `A.` 前缀**，顺序即 A/B/C/D；非选择题省略',
          },
          answer: str('答案：选择题填选项字母（单选 `A`、多选 `ABC`）；判断题填 `对`/`错`；简答题填参考答案'),
          analysis: str('解析（单解析；一题多解请用 analyses）'),
          analyses: {
            type: 'array',
            description: '一题多解的多条解析；每项 { title, content }。省略则只有 analysis 单条',
            items: {
              type: 'object',
              properties: {
                title: str('解法名，如「解法二：直接硬算」；可空'),
                content: str('解法正文（Markdown + 可含 LaTeX）'),
              },
              required: ['content'],
            },
          },
          summary: str('一句话考点概述（列表折叠行显示）；一般交给 akg_generate_question_summary 生成，可不填'),
          sub_questions: subQuestionsField,
          full_score: fullScoreField,
          difficulty: difficultyField,
          relate_knowledge_ids: {
            type: 'array',
            items: { type: 'string' },
            description:
              '关联知识点 ID：概念题一般 1 个，综合题可多个（这直接决定题目卡片上「关联知识点」图有几个节点）',
          },
          diagnosis_hint: str('错因预判：学生若答错，大概率是哪个误区'),
          pitfall: str('易错点提醒（支持 Markdown 与 $公式$）'),
          source: {
            type: 'string',
            description:
              '来源类别，默认 manual。**不做白名单限制**（R61）：ai=AI 抽取、manual=手工录入、' +
              'exam=真题卷。自定义取值也会如实落库，且立刻可被 akg_list_questions 的 source 过滤命中。',
          },
          source_detail: str('来源说明（自由文本），如「高数期末卷 A·第 3 题」「MIT 6.824 2017 Final」'),
        },
        required: ['content'],
      },
      handler: (a) => api.createQuestion(a),
    },
    {
      name: 'akg_question_detail',
      description:
        '读取单题**全字段**详情：题干、选项、答案、单解析 / 多解析（analyses）、**各小问（sub_questions）**、' +
        '难度系数、错因预判、易错点、来源类型与来源说明、关联知识点 ID、作答统计（次数 / 最近作答时间）。' +
        '改题之前**先用它把当前内容读出来**——`akg_update_question` 是 PATCH 语义，' +
        '而 `analyses` / `sub_questions` 又都是整体替换，不看原文就改很容易把其它解法 / 其它小问冲掉。',
      inputSchema: {
        type: 'object',
        properties: { question_id: str('题目 ID') },
        required: ['question_id'],
      },
      handler: (a) => api.questionDetail(a.question_id as string),
    },
    {
      name: 'akg_update_question',
      description:
        '更新题目字段（**PATCH 语义**：只改传入的字段，未传的保持原值）。' +
        '`analyses` 是整体替换——传完整数组即覆盖全部解析块，传 `[]` 退回单一 analysis；' +
        '想「加一种解法」请先用 akg_question_detail 把现有 analyses 取出来再追加。' +
        '`sub_questions`（一题多问的各小问）同样是**整体替换**，用法同 akg_create_question。\n' +
        '录入格式约定同 akg_create_question：`content` **只放题干**，' +
        '`options` 每项**只填内容、不带 `A.` 前缀**，`answer` 填选项字母；' +
        '传 `options` 是**整体替换**（不是追加）。\n' +
        '**字段级操作（R55，推荐，替代「读-改-写」）**：数组不必整组重发，按键（数组用**下标**，从 0 起）定位到某一条：\n' +
        '· 正文：`content_append` 追加一节，或 `content_search_replace:{old,new,all?}` 只改一处；\n' +
        '· 选项：`option_search_replace:{id,old,new,all?}` / `option_upsert:{index?,text}` / `option_remove:{id}`；\n' +
        '· 多解：`analysis_search_replace` / `analysis_upsert:{index?,title?,content}` / `analysis_remove`；\n' +
        '· 小问：`sub_question_search_replace` / `sub_question_upsert:{index?,...}` / `sub_question_remove`。\n' +
        '每个数组的「整体替换 + 三种逐条操作」互斥，一次只能给一个；找不到下标 / 片段一律 400，绝不静默不动。\n' +
        mdCheckDoc +
        '（题目按字段分开体检：`field` 会是 `content` / `options[2]` / `analyses[0].content` 等。）',
      inputSchema: {
        type: 'object',
        properties: {
          question_id: str('题目 ID'),
          content: str('新题干（**只放题目本身**，不要把选项写进来）'),
          content_append: contentAppendField,
          content_search_replace: contentSearchReplaceField,
          type: {
            type: 'string',
            enum: ['judge', 'single', 'multiple', 'short'],
            description: '题型：judge 判断 / single 单选 / multiple 多选 / short 简答·计算',
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: '选择题选项（**整体替换**），每项只填内容、不带 `A.` 前缀，顺序即 A/B/C/D',
          },
          option_search_replace: itemSearchReplaceField('选项', '目标选项的下标（0=A）'),
          option_upsert: {
            type: 'object',
            description:
              '按下标替换 / 追加**一条**选项：{ "index": "目标下标（省略=追加到末尾）", "text": "选项内容" }。' +
              '与 options（整体替换）及其它 option_* 互斥；到 26 项上限再追加会 400。⚠ 下标即选项字母（0=A）',
            properties: {
              index: { type: 'string', description: '目标选项下标（0=A，1=B…）；省略则追加一条' },
              text: { type: 'string', description: '选项内容（必填，不带 `A.` 前缀）' },
            },
            required: ['text'],
          },
          option_remove: itemRemoveField('选项', '要删选项的下标（0=A）'),
          answer: str('新答案：选择题填选项字母（单选 `A`、多选 `ABC`）'),
          analysis: str('单解析正文'),
          analyses: {
            type: 'array',
            description: '一题多解的多条解析（整体替换）；每项 { title, content }',
            items: {
              type: 'object',
              properties: {
                title: str('解法名'),
                content: str('解法正文'),
              },
              required: ['content'],
            },
          },
          analysis_search_replace: itemSearchReplaceField('多解解析', '目标解析的下标（0 起）'),
          analysis_upsert: {
            type: 'object',
            description:
              '按下标替换 / 追加**一条**多解解析：{ "index": "目标下标（省略=追加）", "title": "解法名", "content": "解法正文" }。' +
              '只覆盖传入字段；与 analyses（整体替换）及其它 analysis_* 互斥',
            properties: {
              index: { type: 'string', description: '目标解析下标（0 起）；省略则追加一条' },
              title: { type: 'string', description: '解法名；省略则沿用原值（新增时为空白）' },
              content: { type: 'string', description: '解法正文（必填）' },
            },
            required: ['content'],
          },
          analysis_remove: itemRemoveField('多解解析', '要删解析的下标（0 起）'),
          summary: str('一句话考点概述'),
          sub_questions: subQuestionsField,
          sub_question_search_replace: itemSearchReplaceField('小问', '目标小问的下标（0 起）'),
          sub_question_upsert: {
            type: 'object',
            description:
              '按下标替换 / 追加**一个小问**：{ "index": "目标下标（省略=追加）", ...小问字段 }。' +
              '只覆盖传入字段，其余沿用原值；与 sub_questions（整体替换）及其它 sub_question_* 互斥',
            properties: {
              index: { type: 'string', description: '目标小问下标（0 起）；省略则追加一个小问' },
              label: str('本问标号，如 (1)；省略则沿用原值（新增时空白）'),
              content: str('本问的提问内容（必填）'),
              type: { type: 'string', enum: ['judge', 'single', 'multiple', 'short'], description: '本问题型；省略沿用原值' },
              options: { type: 'array', items: { type: 'string' }, description: '本问选项；省略沿用原值' },
              answer: str('本问答案；省略沿用原值'),
              score: { type: 'number', description: '本问分值；省略沿用原值' },
              analysis: str('本问解析；省略沿用原值'),
              analyses: { type: 'array', description: '本问自身的一题多解；省略沿用原值', items: { type: 'object', properties: { title: str('解法名'), content: str('解法正文') }, required: ['content'] } },
            },
            required: ['content'],
          },
          sub_question_remove: itemRemoveField('小问', '要删小问的下标（0 起）'),
          full_score: fullScoreField,
          difficulty: difficultyField,
          diagnosis_hint: str('错因预判'),
          pitfall: str('易错点提醒'),
          source_detail: str('来源说明（自由文本），如「高数期末卷 A·第 3 题」'),
          relate_knowledge_ids: { type: 'array', items: { type: 'string' }, description: '关联知识点（整体替换）' },
        },
        required: ['question_id'],
      },
      handler: ({ question_id, ...patch }) => api.updateQuestion(question_id as string, patch),
    },
    {
      name: 'akg_delete_question',
      description:
        '软删除题目（可追溯）。会**一并清理**它的从属数据：作答历史（question_attempt）、评论、向量索引——' +
        '避免留下「题目没了但错题集里还有它」的半截数据。主要用于**去重与纠错**（删掉录错或重复的题）。',
      inputSchema: {
        type: 'object',
        properties: { question_id: str('题目 ID') },
        required: ['question_id'],
      },
      handler: (a) => api.deleteQuestion(a.question_id as string),
    },
    {
      name: 'akg_list_questions',
      description:
        '列出题目（默认**含完整题干与解析**）。不传 `knowledge_id` 时列全库；传了则只列该知识点的配套题目。\n' +
        '**两个实测痛点（R26 已修）**：\n' +
        '① 按**父节点**查常返回空——题目关联的是子节点。加 `subtree: true` 即把子孙节点的题一并列出；\n' +
        '② 全库列表一次刷屏几十道完整题干 + 全套解析，又大又杂。加 `mode: "summary"` 只回定位摘要' +
        '（题干截断到 80 字、不含解析），要全文再用 akg_question_detail；也可用 `source` / `since` / `until` 先收窄。\n' +
        '只为定位/检索题目时请优先用 akg_question_search（语义搜题）。【若参数都不传，请显式传空对象 {}】',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('可选：只列该知识点关联的题目；省略则列全库'),
          subtree: {
            type: 'boolean',
            description:
              '可选：配合 knowledge_id 使用。true = 连同**所有子孙节点**的题一起列出（父节点查题返回空时用这个）',
          },
          source: {
            type: 'string',
            description:
              '可选：按来源类别过滤（具体出处看题的 source_detail 字段）。' +
              '**取值不做白名单限制**——库里实际存在的值都能筛（已知：ai / manual / exam）。' +
              '传库里没有的值不会静默返回全库，后端会回 400 并列出可选值。',
          },
          since: str('可选：只要该时间（含）之后创建的题，ISO 时间串，如 2026-10-01T00:00:00Z'),
          until: str('可选：只要该时间（含）之前创建的题，ISO 时间串'),
          mode: {
            type: 'string',
            enum: ['full', 'summary'],
            description:
              '可选：full（默认）= 完整字段；summary = 只回定位摘要（题干截断、不含解析），列表巨大时用',
          },
          limit: { type: 'number', description: '可选：最多返回几条，避免一次刷屏' },
        },
        required: [],
      },
      handler: async (a) => {
        const all = await api.listQuestions({
          knowledgeId: a.knowledge_id as string | undefined,
          subtree: a.subtree === true,
          source: a.source as string | undefined,
          since: a.since as string | undefined,
          until: a.until as string | undefined,
          mode: (a.mode as string | undefined) ?? 'full',
          limit: typeof a.limit === 'number' ? Math.max(0, Math.floor(a.limit)) : undefined,
        })
        return Array.isArray(all) ? all : []
      },
    },
    {
      name: 'akg_question_revisions',
      description:
        '获取某道题的**历史版本列表**（最近优先，含每版完整快照）。' +
        '每次 `akg_update_question` 之前都会自动存一版，于是「改错了」有得退。' +
        '与知识点侧的 akg_knowledge_revisions 对齐。' +
        '注意快照是整题的 JSON，题多时会比较长——只有确实要回滚时才拉。',
      inputSchema: {
        type: 'object',
        properties: { question_id: str('题目 ID') },
        required: ['question_id'],
      },
      handler: (a) => api.questionRevisions(a.question_id as string),
    },
    {
      name: 'akg_rollback_question',
      description:
        '把题目**回滚到指定历史版本**（回滚前会先把当前状态存为新版本，所以回滚本身也能再回滚）。' +
        '先用 akg_question_revisions 拿到 revision_id。' +
        '版本必须属于该题，否则返回 404（不会把别的题的快照套上来）。' +
        '与知识点侧的 akg_rollback_knowledge 对齐。',
      inputSchema: {
        type: 'object',
        properties: {
          question_id: str('题目 ID'),
          revision_id: str('目标历史版本 ID（从 akg_question_revisions 取）'),
        },
        required: ['question_id', 'revision_id'],
      },
      handler: (a) => api.rollbackQuestion(a.question_id as string, a.revision_id as string),
    },
    {
      name: 'akg_generate_question_summary',
      description:
        '为题目生成 **AI 一句话考点概述**（列表折叠行显示，取代对题干的字符截断——截断会得到「…所截得的部」这种半截话，' +
        '概述则是「利用对称性化简二重积分」这种考点级抽象）。传 `question_id` 生成单题；只传 `knowledge_id` 批量补齐该知识点的配套题目；' +
        '都不传则批量补齐全库**尚无概述**的题。已有概述默认跳过（幂等，可反复调用补齐），`force:true` 才覆盖重生成。' +
        '需配置 LLM（LLM_CHAT_PROVIDER + API key），未配置时返回 502。【若三个参数都不传，请显式传空对象 {}】',
      inputSchema: {
        type: 'object',
        properties: {
          question_id: str('要生成概述的单题 ID（可选）'),
          knowledge_id: str('只处理该知识点下的配套题目（可选）'),
          limit: { type: 'number', description: '批量时最多处理几道题，默认 20，防止一次打爆 API 配额' },
          force: { type: 'boolean', description: 'true = 连已有概述的题也重新生成；默认 false' },
        },
        required: [],
      },
      handler: (a) => {
        if (a.question_id) return api.generateQuestionSummary(a.question_id as string)
        return api.generateQuestionSummaries({
          knowledge_id: a.knowledge_id as string | undefined,
          force: a.force as boolean | undefined,
          limit: a.limit as number | undefined,
        })
      },
    },
    {
      name: 'akg_question_attempts',
      description:
        '查某题的**作答历史**（时间倒序，最新在前）。每题可以反复作答，每次的记录都在这里：' +
        '当次作答原文、对错、SM-2 grade、用时。用于「这题做过几次 / 上次错在哪 / 有没有进步」。',
      inputSchema: {
        type: 'object',
        properties: {
          question_id: str('题目 ID'),
          limit: { type: 'number', description: '最多返回几条，默认 20' },
        },
        required: ['question_id'],
      },
      handler: (a) => api.questionAttempts(a.question_id as string, a.limit as number | undefined),
    },
    {
      name: 'akg_create_relation',
      description:
        '建立知识点之间的关联（前置/相关/易混）。**同向同类型幂等**：重复建不会产生第二条，' +
        '且响应会带 `duplicated: true` 告诉你「命中了已有的」，可用来确认修正笔误后的重发有没有生效。\n' +
        '**方向语义（重要，别建反）**：`source → target` 读作「source 是 target 的前置/依据」。' +
        '`prerequisite`（前置）：先学 source 再学 target，如「换元积分法 → 双元法」= 先会换元才会双元；' +
        '`related`（相关）：平级互参，方向不承载语义；`confusable`（易混）：容易互相混淆的两个概念。\n' +
        '出错时报错会指明是哪个 ID 不存在（`source_id "kn_x" 不存在`），不必逐条比对。',
      inputSchema: {
        type: 'object',
        properties: {
          source_id: str('源知识点 ID（prerequisite 语义下 = 前置，先学它）'),
          target_id: str('目标知识点 ID（prerequisite 语义下 = 后学它）'),
          relation_type: {
            type: 'string',
            enum: ['prerequisite', 'related', 'confusable'],
            description:
              '默认 related。prerequisite=前置（source 先学，是 target 的基础）；' +
              'related=相关（平级互参）；confusable=易混（容易搞混的两个概念）',
          },
        },
        required: ['source_id', 'target_id'],
      },
      handler: (a) => api.createRelation(a),
    },
    {
      name: 'akg_create_relations',
      description:
        '批量建立关联关系（**单事务，逐项返回结果**）。建 N 条关系只需一次调用。' +
        '相比并发发 N 个 akg_create_relation：这里串行写入，不会撞 SQLite 写锁（那是「并行建关系随机失败」的根因），' +
        '且哪条成功哪条失败一目了然——**失败项会带出错的字段名与 ID 值**（如 `source_id "kn_x" 不存在`），' +
        '批量 10 条错 1 条时不必自己逐条比对。同向同类型幂等（成功项带 `duplicated: true`），重复建不会产生第二条。\n' +
        '**方向语义**：`source → target` = 「source 是 target 的前置/依据」。prerequisite 先学 source；' +
        'related 平级互参；confusable 易混。',
      inputSchema: {
        type: 'object',
        properties: {
          relations: {
            type: 'array',
            description: '关系数组，每项 { source_id, target_id, relation_type? }',
            items: { type: 'object' },
          },
        },
        required: ['relations'],
      },
      handler: (a) => api.createRelations(a.relations as Record<string, unknown>[]),
    },
    {
      name: 'akg_migrate_relations',
      description:
        '把某知识点上的**全部**关系（出边 + 入边）改指向另一个知识点。' +
        '用途：重建节点后，旧 ID 的关系会静默失效（外键还指着旧 ID，图谱上看似还在，实际指向已删节点）。' +
        '用它一键接管，不必手工重连 N 条。若目标节点已有等价关系，旧的会被去重删除（结果里 counted 为 dropped）。',
      inputSchema: {
        type: 'object',
        properties: {
          from_id: str('旧节点 ID（关系当前挂在这个节点上）'),
          to_id: str('新节点 ID（关系将改指向它）'),
        },
        required: ['from_id', 'to_id'],
      },
      handler: (a) => api.migrateRelations(a.from_id as string, a.to_id as string),
    },
    {
      name: 'akg_update_relation',
      description:
        '**修改**一条已存在的关联关系：改类型、调权重、改端点、标审核状态。' +
        '只传要改的字段，其余保持原值（PATCH 语义）。\n' +
        '此前关系只能建、不能改也删不掉，AI 录错的边会越积越多——现在可以就地修正，' +
        '不必「删掉重建」（重建要重发全部字段，且 `relation_id` 会变）。\n' +
        '**改动看得见**：响应带 `changed`（真正发生变化的字段名）。若传入值与现状相同，' +
        '返回 400 说明「没有任何可更新字段」，不会白记一次改动。\n' +
        '**两类拒绝**：① 新端点不存在 / 改完变成自环 → 400，报错带字段名与 ID 值；' +
        '② 改完与另一条关系等价（同起点、同终点、同类型）→ 409，并指出冲突的 `relation_id`，' +
        '先删掉冲突那条再改即可。\n' +
        '**只想翻转方向**：同时传 `source_id` = 原终点、`target_id` = 原起点。',
      inputSchema: {
        type: 'object',
        properties: {
          relation_id: str('要修改的关系 ID（必填）'),
          source_id: str('新的起点知识点 ID（不传保持原值）'),
          target_id: str('新的终点知识点 ID（不传保持原值）'),
          relation_type: {
            type: 'string',
            enum: ['prerequisite', 'related', 'confusable'],
            description:
              'prerequisite=前置（source 先学，是 target 的基础）；related=相关（平级互参）；' +
              'confusable=易混。**方向语义**：source → target 读作「source 是 target 的前置/依据」',
          },
          weight: { type: 'number', description: '权重（0-1，默认 1.0）' },
          review_status: {
            type: 'string',
            enum: ['default', 'reviewed', 'rejected'],
            description: '审核状态标记',
          },
        },
        required: ['relation_id'],
      },
      handler: (a) =>
        api.updateRelation(a.relation_id as string, {
          source_id: a.source_id,
          target_id: a.target_id,
          relation_type: a.relation_type,
          weight: a.weight,
          review_status: a.review_status,
        }),
    },
    {
      name: 'akg_delete_relation',
      description:
        '**删除**一条关联关系。关系只存四五个字段、且建关系是幂等的（同向同类型重发不会产生第二条），' +
        '所以这里做硬删除、随时可重建，不做软删——不给每一次图谱查询都加一层 `deleted_at` 过滤。\n' +
        '响应 `deleted` 是被删关系的**快照**：用来确认删掉的确实是这一条，' +
        '也顺带给出重建它所需的全部参数（`source_id` / `target_id` / `relation_type`）。\n' +
        '想一次性清掉某节点上的全部关系，用 `akg_migrate_relations` 会更快（接管到新节点）。',
      inputSchema: {
        type: 'object',
        properties: {
          relation_id: str('要删除的关系 ID（必填）'),
        },
        required: ['relation_id'],
      },
      handler: (a) => api.deleteRelation(a.relation_id as string),
    },
    {
      name: 'akg_search_references',
      description:
        '按**参考文献**检索知识点——回答「这篇文献录进来了吗、录在哪儿」。' +
        '典型用法：手头有一本书/一篇论文，先搜一下再决定要不要录入，避免重复劳动。\n' +
        '⚠️ 这与 `akg_search`（向量语义搜索）**不是一回事**：语义搜索回答「内容相不相关」，' +
        '这里回答「这篇文献有没有被引用过」，用的是**字面匹配**。拿「Goodfellow 深度学习」去语义搜，' +
        '会返回一堆讲深度学习的知识点，但它们未必引用过这本书——那种假阳性会让人以为录过了、' +
        '于是跳过录入，留下没人回头补的缺口。确认「同一篇文献」必须用字面匹配。\n' +
        '匹配前两边都归一化（小写 + 剔除空白与标点），所以多余空格、全角标点、大小写差异都不影响命中；' +
        '多个词默认要求**全部命中**（`mode:"all"`），只记得作者时可放宽为 `mode:"any"`。\n' +
        '每条命中带回**证据**：`index`（第几条）、`ref`（原文）、`snippet`（命中处片段），' +
        '便于最终肉眼确认；同知识点多条命中会聚合，并按命中数排序。',
      inputSchema: {
        type: 'object',
        properties: {
          q: str('检索词：书名 / 论文标题 / 作者 / URL 的任一片段（必填）'),
          limit: { type: 'number', description: '最多返回几个知识点（不传=全部）' },
          mode: {
            type: 'string',
            enum: ['all', 'any'],
            description: 'all（默认）= 每个词都要命中；any = 命中任一即可',
          },
        },
        required: ['q'],
      },
      handler: (a) =>
        api.searchReferences({
          q: String(a.q ?? ''),
          limit: typeof a.limit === 'number' ? a.limit : undefined,
          // 认不出就传 undefined（= 用 shared 里的默认值），不在这边兜底
          mode: a.mode === 'any' ? 'any' : a.mode === 'all' ? 'all' : undefined,
        }),
    },
    {
      name: 'akg_quiz_answer',
      description:
        '作答并批改（模块4）：客观题自动判分并更新掌握度；答错自动进错题集。简答题不可自动判分。',
      inputSchema: {
        type: 'object',
        properties: {
          question_id: str('题目 ID（必填）'),
          answer: str('用户作答内容（必填）'),
          duration: { type: 'number', description: '可选，作答耗时（秒）' },
        },
        required: ['question_id', 'answer'],
      },
      handler: (a) => api.quizAnswer(a),
    },
    {
      name: 'akg_wrong_set',
      description: '错题集：列出答错过的题目（按最近错误时间倒序，含错误次数）' +
        '（无参数，调用时请显式传空对象 {} —— 部分桥接层会漏收完全没有参数块的工具调用。）',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => api.wrongSet(),
    },
    {
      name: 'akg_draw_questions',
      description:
        '按知识点集合随机抽题。可用 `min_score_rate` 过滤：只抽**得分期望比例 ≥ 该值**的题' +
        '（即难度系数 ≥ min_score_rate，越大越简单）——传 0.7 就只抽偏简单的题。',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_ids: { type: 'array', items: { type: 'string' }, description: '知识点 ID 数组（必填）' },
          count: { type: 'number', description: '抽取数量，默认 10' },
          min_score_rate: {
            type: 'number',
            description: '可选，得分期望比例下限 0-1（只抽难度系数 ≥ 该值的题；0.7 = 只抽偏简单的题）',
          },
        },
        required: ['knowledge_ids'],
      },
      handler: (a) =>
        api.drawQuestions({
          knowledgeIds: a.knowledge_ids as string[],
          count: a.count as number | undefined,
          minScoreRate: a.min_score_rate as number | undefined,
        }),
    },
    {
      name: 'akg_search',
      description:
        '向量语义搜索知识点（需配置 embedding API key；未配置时返回 503）。\n' +
        '**R26：每条命中带 `breadcrumb`**（祖先链，各级 {knowledge_id, title}，不含自身）——' +
        '搜「积分方法」能直接看出候选挂在「一元积分」还是「多元积分」下，' +
        '判断「这个父节点下已经有哪些方法、我要建的会不会重复」不必再反复钻树。',
      inputSchema: {
        type: 'object',
        properties: {
          query: str('自然语言查询（必填）'),
          limit: { type: 'number', description: '返回条数，默认 10' },
        },
        required: ['query'],
      },
      handler: (a) => api.search(a.query as string, a.limit as number | undefined),
    },
    {
      name: 'akg_reindex',
      description: '重建全部知识点的向量索引（缓存重建，需 embedding API key）。' +
        '（无参数，调用时请显式传空对象 {} —— 部分桥接层会漏收完全没有参数块的工具调用。）',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => api.reindex(),
    },
    {
      name: 'akg_question_search',
      description: '向量语义搜题（R6）：按自然语言查最相近的题目（需 embedding API key）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: str('自然语言查询（必填）'),
          limit: { type: 'number', description: '返回条数，默认 10' },
        },
        required: ['query'],
      },
      handler: (a) => api.questionSearch(a.query as string, a.limit as number | undefined),
    },
    {
      name: 'akg_reindex_questions',
      description: '重建全部题目的向量索引（缓存重建，需 embedding API key）。' +
        '（无参数，调用时请显式传空对象 {} —— 部分桥接层会漏收完全没有参数块的工具调用。）',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => api.reindexQuestions(),
    },
    {
      name: 'akg_auto_link',
      description:
        '手动触发某知识点与语义相近题目的自动关联（R6），返回新增关联数。向量索引需已就绪。',
      inputSchema: {
        type: 'object',
        properties: { knowledge_id: str('知识点 ID（必填）') },
        required: ['knowledge_id'],
      },
      handler: (a) => api.autoLinkKnowledge(a.knowledge_id as string),
    },
    {
      name: 'akg_draft_create',
      description:
        '缓存区（R1）：把一段未处理的原始材料存入草稿区（不触发拆解）。适合从其他对话/来源粘贴的、跨学科或格式混乱的文本。',
      inputSchema: {
        type: 'object',
        properties: {
          content: str('原始材料（Markdown，必填）'),
          title: str('可选标题（缺省时由内容首行推导）'),
          note: str('可选备注'),
        },
        required: ['content'],
      },
      handler: (a) => api.createDraft(a),
    },
    {
      name: 'akg_draft_list',
      description: '缓存区（R1）：列出草稿。status 可选 active（活动）/ archived（归档区）；省略则全部。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['active', 'archived'], description: '过滤状态，省略返回全部' },
        },
        required: [],
      },
      handler: (a) => api.listDrafts(a.status as 'active' | 'archived' | undefined),
    },
    {
      name: 'akg_draft_get',
      description: '缓存区（R1）：读取单条草稿全文（含处理结果摘要），供 AI 直接消费材料内容。',
      inputSchema: {
        type: 'object',
        properties: { draft_id: str('草稿 ID（必填）') },
        required: ['draft_id'],
      },
      handler: (a) => api.getDraft(a.draft_id as string),
    },
    {
      name: 'akg_draft_update',
      description: '缓存区（R1）：编辑草稿内容/标题/备注。',
      inputSchema: {
        type: 'object',
        properties: {
          draft_id: str('草稿 ID（必填）'),
          content: str('新内容'),
          title: str('新标题'),
          note: str('新备注'),
        },
        required: ['draft_id'],
      },
      handler: ({ draft_id, ...patch }) => api.updateDraft(draft_id as string, patch),
    },
    {
      name: 'akg_draft_process',
      description:
        '创作/缓存区（R1+R13）：处理草稿——用固定模型 + 固定拆解规范把材料拆解为原子知识点树并直接入库（无审核环节）。多学科由 AI 自动判断；parent_id 省略则建为顶级。is_orphan=true 且未指定 parent_id 时，顶级结果落入暂存区（未归档岛）。处理成功后草稿自动归档。',
      inputSchema: {
        type: 'object',
        properties: {
          draft_id: str('草稿 ID（必填）'),
          parent_id: str('可选，挂到已有父节点下；省略则由 AI 自行判断'),
          tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组' },
          is_orphan: {
            type: 'boolean',
            description: '可选：未指定 parent_id 时，顶级拆解结果落入暂存区（未归档岛）',
          },
        },
        required: ['draft_id'],
      },
      handler: ({ draft_id, ...payload }) => api.processDraft(draft_id as string, payload),
    },
    {
      name: 'akg_draft_publish',
      description:
        '创作页（R13）：把整篇草稿发布为「单个知识点」（与 akg_draft_process 的 AI 拆解互补）。parent_id 省略/为空 → 落入暂存区（未归档岛），稍后归位；发布成功后草稿自动归档。',
      inputSchema: {
        type: 'object',
        properties: {
          draft_id: str('草稿 ID（必填）'),
          parent_id: str('可选，挂到已有父节点下；省略/为空 → 落入暂存区'),
          title: str('可选，覆盖知识点标题（缺省用草稿标题或内容首行）'),
          knowledge_type: {
            type: 'string',
            enum: ['mechanism', 'derivation', 'fact', 'argument', 'skill'],
            description: '可选，知识点类型（默认 fact）。只接受这 5 个值，其它值返回 400',
          },
          tag_ids: { type: 'array', items: { type: 'string' }, description: '标签 ID 数组' },
        },
        required: ['draft_id'],
      },
      handler: ({ draft_id, ...payload }) => api.publishDraft(draft_id as string, payload),
    },
    {
      name: 'akg_draft_archive',
      description: '缓存区（R1）：归档草稿（移出活动区，材料保留，可再转回或重新处理）。',
      inputSchema: {
        type: 'object',
        properties: { draft_id: str('草稿 ID（必填）') },
        required: ['draft_id'],
      },
      handler: (a) => api.archiveDraft(a.draft_id as string),
    },
    {
      name: 'akg_draft_unarchive',
      description: '缓存区（R1）：把归档区草稿转回活动区。',
      inputSchema: {
        type: 'object',
        properties: { draft_id: str('草稿 ID（必填）') },
        required: ['draft_id'],
      },
      handler: (a) => api.unarchiveDraft(a.draft_id as string),
    },
    {
      name: 'akg_draft_delete',
      description: '缓存区（R1）：删除草稿（材料已入库或不再需要）。',
      inputSchema: {
        type: 'object',
        properties: { draft_id: str('草稿 ID（必填）') },
        required: ['draft_id'],
      },
      handler: (a) => api.deleteDraft(a.draft_id as string),
    },
    {
      name: 'akg_record_read',
      description:
        '阅读计数（R5）：记录一次知识点阅读。打开详情页即计入（每小时冷却一次，防刷）；可选回传本次停留秒数（始终累加）。',
      inputSchema: {
        type: 'object',
        properties: {
          knowledge_id: str('知识点 ID（必填）'),
          duration_sec: { type: 'number', description: '可选，本次停留秒数' },
        },
        required: ['knowledge_id'],
      },
      handler: (a) => api.recordRead(a.knowledge_id as string, a.duration_sec as number | undefined),
    },
    {
      name: 'akg_comment_list',
      description:
        '评论区（R4）：列出某知识点或题目的模拟学生评论。status 可选 open（待处理）/ adopted（已采纳）/ dismissed（已忽略）。',
      inputSchema: {
        type: 'object',
        properties: {
          target_type: { type: 'string', enum: ['knowledge', 'question'], description: '目标类型' },
          target_id: str('目标 ID（知识点或题目）'),
          status: { type: 'string', enum: ['open', 'adopted', 'dismissed'], description: '可选状态过滤' },
        },
        required: ['target_type', 'target_id'],
      },
      handler: (a) =>
        api.comments(a.target_type as 'knowledge' | 'question', a.target_id as string, a.status as string | undefined),
    },
    {
      name: 'akg_comment_generate',
      description:
        '评论区（R4）：让 AI 扮演若干学生角色，对某知识点/题目提问挑刺，暴露讲解不足。只生成「评论 + 优化建议」，不自动修改 content。',
      inputSchema: {
        type: 'object',
        properties: {
          target_type: { type: 'string', enum: ['knowledge', 'question'], description: '目标类型' },
          target_id: str('目标 ID（知识点或题目）'),
          count: { type: 'number', description: '生成几条（默认 3，最多 5 个预设角色）' },
        },
        required: ['target_type', 'target_id'],
      },
      handler: (a) => api.generateComments(a),
    },
    {
      name: 'akg_comment_add',
      description: '评论区（R4）：人工新增一条评论（source=manual，预留真人社区）。',
      inputSchema: {
        type: 'object',
        properties: {
          target_type: { type: 'string', enum: ['knowledge', 'question'] },
          target_id: str('目标 ID'),
          content: str('评论正文（必填）'),
          role: str('角色名（可选，默认「我」）'),
          suggestion: str('优化建议（可选）'),
        },
        required: ['target_type', 'target_id', 'content'],
      },
      handler: (a) => api.addComment(a),
    },
    {
      name: 'akg_comment_update',
      description:
        '评论区（R4）：更新评论。「采纳建议」= 把 status 置为 adopted（不自动改 content，改动仍走 akg_update_knowledge 以留存历史版本）。',
      inputSchema: {
        type: 'object',
        properties: {
          comment_id: str('评论 ID（必填）'),
          status: { type: 'string', enum: ['open', 'adopted', 'dismissed'], description: '新状态' },
          content: str('修正后的评论正文'),
          suggestion: str('修正后的建议'),
        },
        required: ['comment_id'],
      },
      handler: ({ comment_id, ...patch }) => api.updateComment(comment_id as string, patch),
    },
    {
      name: 'akg_comment_delete',
      description: '评论区（R4）：删除一条评论。',
      inputSchema: {
        type: 'object',
        properties: { comment_id: str('评论 ID（必填）') },
        required: ['comment_id'],
      },
      handler: (a) => api.deleteComment(a.comment_id as string),
    },
    {
      name: 'akg_ingest_prepare',
      description:
        '统一录入编排第一步：解析材料 → 视觉重转录 → 出知识点/题目计划。**只读，一行不写库**。' +
        'token/file/plan 三选一；parent_id 必填。返回的 plan 交给 akg_ingest_commit 落库。',
      inputSchema: {
        type: 'object',
        properties: {
          parent_id: str('挂载点知识点 ID（必填）'),
          token: str('解析缓存 token（sha256）'),
          file: str('PDF 文件路径（与 token 二选一）'),
          plan: { type: 'object', description: '已有计划对象（与前两者三选一）' },
          chapter: str('限定章节，如「第6章」'),
          source_name: str('源名（建卷标题）'),
          sections: { type: 'array', items: { type: 'string' }, description: '只跑指定节' },
          limit: { type: 'number', description: '限制节数（调试用）' },
        },
        required: ['parent_id'],
      },
      handler: (a) => api.ingestPrepare(a),
    },
    {
      name: 'akg_ingest_commit',
      description:
        '统一录入编排第二步：把 akg_ingest_prepare 返回的 plan 落库，并可挂载题目。' +
        '**会写库**，请先审阅计划；paper=false 表示题进散题池不建卷。',
      inputSchema: {
        type: 'object',
        properties: {
          plan: { type: 'object', description: 'prepare 返回的 plan（必填）' },
          source_hash: str('prepare 返回的 source_hash，保证题目查重口径一致'),
          allow_partial: { type: 'boolean', description: '有节抽取失败时仍落库，默认 false' },
          link: { type: 'boolean', description: '落库后立刻挂题，默认 true' },
          paper: { type: 'object', description: '建卷参数；传 false 则不建卷' },
        },
        required: ['plan'],
      },
      handler: (a) => api.ingestCommit(a),
    },
  ]

  // ---------------------------------------------------------------------------
  // R50：对外工具集——把 63 个「一动作一工具」按资源域合并为 12 个 action 派发工具。
  //
  // 每个工具带一个必填 action 字段；handler 直接复用 LEGACY_TOOLS 的处理器
  // （行为零变化、不重复维护），并按旧定义的 required 做运行期必填校验。
  // 好处：客户端工具清单从 63 项降到 12 项，模型注意力不再被同类工具的细微差别稀释。
  // schema 平铺（不写 oneOf 联合——多数 MCP 客户端渲染联合类型很差）；
  // 每个动作真正需要的字段由 handler 校验并给出清晰报错。
  // ---------------------------------------------------------------------------



  /** 多行描述拼接（避免在每处手写换行转义）。 */
  const d = (...lines: string[]): string => lines.join('\n')

  function findLegacy(name: string): ToolDef {
    const t = LEGACY_TOOLS.find((x) => x.name === name)
    if (!t) throw new Error(`内部错误：合并层引用了不存在的工具 ${name}`)
    return t
  }

  /**
   * 为一个合并工具生成「照着抄就能用」的调用示例（用它的第一个 action）。
   *
   * 报错里给例子比给列表有效：模型对「action 必须是 A/B/C」这种否定式描述会停在原地，
   * 而对一个具体形状（`{"action":"update","knowledge_id":"kn_xxx","content":"…"}`）
   * 通常直接模仿。只取第一个 action，避免示例过长反而挤占上下文。
   */
  function exampleForFirstAction(actions: Array<[string, string]>): string {
    const first = actions[0]
    if (!first) return '{}'
    const [action, legacyName] = first
    const schema = findLegacy(legacyName).inputSchema
    const req = ((schema.required as string[] | undefined) ?? []).filter((k) => k !== 'action')
    const props = Object.keys((schema.properties ?? {}) as Record<string, unknown>)
    const sample = (k: string): unknown => {
      if (/^knowledge_id$|^question_id$|^id$|^target_id$|^draft_id$|^tag_id$|^comment_id$|^revision_id$|^queue_id$|^relation_id$|^source_id$/.test(k)) {
        return 'kn_xxxx（真实 id，取自工具返回）'
      }
      if (k === 'action') return action
      if (/^(tag_ids|knowledge_ids|relations|ops)$/.test(k)) return []
      if (/^(limit|count|depth|children|height|grade|weight|difficulty)$/.test(k)) return 1
      if (/^(dry_run|is_orphan|all|subtree)$/.test(k)) return false
      return '…'
    }
    const parts: string[] = [`"action": ${JSON.stringify(action)}`]
    // 必填优先，再补一两个可选关键字段（让示例像真的）
    for (const k of req) parts.push(`${JSON.stringify(k)}: ${JSON.stringify(sample(k))}`)
    for (const k of props.filter((x) => !req.includes(x) && x !== 'action').slice(0, 2)) {
      parts.push(`${JSON.stringify(k)}: ${JSON.stringify(sample(k))}`)
    }
    return `{${parts.join(', ')}}`
  }

  /**
   * 从参数反推 `action`（只在信号明确时猜，猜不出返回 null）。
   *
   * 为什么不一律猜：误判比报错更糟——「想删却猜成建」会真的写进库且不可逆。
   * 所以规则是**按「只有该动作才有的字段」判定**，任何一个字段有歧义就放弃。
   *
   * 实测触发场景（2026-11-05）：模型发出 `akg_knowledge({})` 空参数。空对象本身
   * 没有字段可推，这里会返回 null → 走报错，但**报错里带上了逐动作必填清单**，
   * 模型拿到清单重试的成功率远高于只看到「action 必须是 …」。
   */
  function inferAction(
    actions: Array<[string, string]>,
    args: Record<string, unknown>,
    actionNames: string[],
  ): string | null {
    const keys = Object.keys(args).filter((k) => k !== 'action')
    if (keys.length === 0) return null // 空参数无从推断

    /** action → 该动作的字段集合 */
    const owning = new Map<string, Set<string>>()
    /** action → 该动作的必填字段（不含 action） */
    const requiredOf = new Map<string, string[]>()
    /** 字段 → 拥有它的动作 */
    const seen = new Map<string, string[]>()
    for (const [action, legacyName] of actions) {
      const schema = findLegacy(legacyName).inputSchema
      const props = Object.keys((schema.properties ?? {}) as Record<string, unknown>)
      const req = ((schema.required as string[] | undefined) ?? []).filter((k) => k !== 'action')
      owning.set(action, new Set(props))
      requiredOf.set(action, req)
      for (const p of props) {
        const arr = seen.get(p) ?? []
        arr.push(action)
        seen.set(p, arr)
      }
    }

    // 候选一：本次字段都在它范围内，且至少有一个字段**只有它有**
    const byUnique = actionNames.filter((action) => {
      const props = owning.get(action)!
      if (!keys.every((k) => props.has(k))) return false
      return keys.some((k) => (seen.get(k) ?? []).length === 1)
    })
    if (byUnique.length === 1) return byUnique[0]!

    // 候选二：**必填字段齐了**、且缺的那一边说不通。
    // 这一条是为 `{title, content}` 这类「create 和 update 都收 content」的歧义准备：
    // 它同时满足「字段都在范围内」，靠 unique 判不出来；但 create 的必填是 title（已给），
    // update 的必填是 knowledge_id（没给）——只有 create 说得通。
    const byRequired = actionNames.filter((action) => {
      const props = owning.get(action)!
      if (!keys.every((k) => props.has(k))) return false
      const req = requiredOf.get(action) ?? []
      return req.length > 0 && req.every((k) => args[k] !== undefined)
    })
    return byRequired.length === 1 ? byRequired[0]! : null
  }

  /** 把资源域的多个旧工具合成一个 action 派发工具。 */
  function buildMergedTool(spec: MergedToolSpec): ToolDef {
    const actions = Object.entries(spec.actions)
    const actionNames = actions.map(([a]) => a)

    /**
     * 每个 action 自己的必填参数，写进 `action` 的 description。
     *
     * **为什么必须写在这里**（R60 日志分析的结论）：合并后 `required` 只能是 `['action']`，
     * 逐动作的必填（如 `similar` 要 `content`）在 schema 里**完全不可见**，
     * 只在运行时由 handler 抛错。于是模型只能靠试错：
     * 日志里 `akg_question` 有 39 个平铺属性，模型看到 `query`（属于 `search`）
     * 就拿它去调 `similar`，被拒后再猜一次——8 次报错里 5 次是这么来的。
     *
     * 塞进 description 而不是用 `if/then/allOf` 条件 schema：后者在 OpenAI 兼容层
     * （本项目走 nvidia 端点）支持不稳，而 description 是**所有**端点都保证会喂给模型的。
     * 代价是 url 长一点，但它比一次失败的往返便宜。
     */
    const requiredNote = actions
      .map(([action, legacyName]) => {
        const req = (findLegacy(legacyName).inputSchema.required as string[] | undefined) ?? []
        const fields = req.filter((k) => k !== 'action')
        return fields.length > 0 ? `${action}→${fields.join('+')}` : `${action}→(无)`
      })
      .join('；')

    const properties: Record<string, unknown> = {
      action: {
        type: 'string',
        enum: actionNames,
        description:
          `要执行的动作：${actionNames.join(' / ')}。\n` +
          `**各动作的必填参数**（schema 的 required 只有 action，逐动作必填在这里）：${requiredNote}。\n` +
          '调用前先对照这一行确认参数齐全，缺了会被拒。',
      },
    }
    // 平铺各动作的字段（同名以先出现者为准；同一字段在不同动作里类型一致）。
    for (const [, legacyName] of actions) {
      const legacyProps = findLegacy(legacyName).inputSchema.properties as
        | Record<string, unknown>
        | undefined
      for (const [k, v] of Object.entries(legacyProps ?? {})) {
        if (!(k in properties)) properties[k] = v
      }
    }
    return {
      name: spec.name,
      description: spec.description,
      inputSchema: { type: 'object', properties, required: ['action'] },
      ...(spec.write ? { write: true } : {}),
      handler: async (a) => {
        const rawAction: unknown = a.action
        let actionName: string | null =
          typeof rawAction === 'string' && rawAction in spec.actions ? rawAction : null
        /**
         * `action` 缺失时**从其余参数推断**，不要直接报错。
         *
         * 实测（2026-11-05）模型会发出 `akg_knowledge({})` —— 一个空对象，
         * 连 `action` 都没有。此时硬报「action 必须是 …（收到 undefined）」的后果是
         * **模型直接放弃**：它接着回一句「抱歉我刚才没指定 action，您希望我做什么？」，
         * 这一轮白跑、用户还得再催一遍。
         *
         * 而「空参数」这种情况的意图其实是很明确的信号：这一组参数里出现了哪些字段，
         * 就说明它想干哪件事。只有真的推不出来时才报错。
         */
        if (actionName === null) {
          const guess = inferAction(actions, a, actionNames)
          if (guess) {
            a = { ...a, action: guess }
            actionName = guess
          } else {
            /**
             * 空参数 / 参数无法推断时，报错要写成**可以照着做的一句**。
             *
             * 实测这句报错的措辞直接决定模型下一步：原来的「action 必须是 …」是纯否定，
             * 模型读完就放弃并反问用户（`akg_question` 里也见过同样的放弃）。
             * 换成「把 action 和必填一起传」+ 一个具体可抄的例子后，它会自己重试。
             */
            const example = exampleForFirstAction(actions)
            throw new Error(
              `${spec.name}：这次调用没有可识别的 action（收到「${String(rawAction)}」）。` +
                `action 必须是 ${actionNames.join(' / ')} 之一。` +
                `**每个 action 的必填参数**：${requiredNote}。` +
                `正确写法举例：${spec.name}(${example}) —— 请带上 action 与该 action 的必填参数重新调用，不要空参数调用。`,
            )
          }
        }
        const action = actionName
        const legacy = findLegacy(spec.actions[action] as string)
        const args: Record<string, unknown> = { ...a }
        delete args.action
        const required = (legacy.inputSchema.required as string[] | undefined) ?? []
        // 别名兜底：模型常用「另一个动作里的同义字段」来填这个动作。
        // 合并后所有字段平铺在同一个 schema 里，`similar` 要 `content`、`search` 要 `query`，
        // 模型看到 `query` 就用了（日志实测）。与其让它重试，不如直接接住。
        if (required.includes('content') && args.content === undefined && typeof args.query === 'string') {
          args.content = args.query
        }
        const missing = required.filter((k) => args[k] === undefined)
        if (missing.length > 0) {
          throw new Error(`${spec.name} 的 action=${action} 缺少必填参数：${missing.join(', ')}`)
        }
        return legacy.handler(args)
      },
    }
  }

  /** 对外工具清单（12 个）：按资源域合并，动作放进 action 字段。 */
  const TOOLS: ToolDef[] = [
    findLegacy('akg_health'),
    buildMergedTool({
      name: 'akg_knowledge',
      write: true,
      description: d(
        '知识点增删改（写操作，真实落库）。按 action 选择：',
        '· create：新建原子知识点（title 必填）。parent_id 省略=顶级；is_orphan=true=未归档孤立点（渐进建树）；references 填参考文献数组；visualizations 填自包含 HTML 交互件（正文下方沙箱展示）；content_file 传本地 .md 绝对路径当正文、visualization_file 传本地 .html（各自与对应数组字段二选一）。写完回 md_check（渲染体检）；同父同名回 duplicate_warning（软提示，不拦截）。',
        '· update：PATCH 语义，只改传入字段（content 传空串=清空正文）。字段级操作：tag_ids+tag_mode(replace/add/remove)、content_append、content_search_replace{old,new,all}、before_id/after_id 排序。动了正文回 md_check。**注意：update 不接受 parent_id——要换父节点请用 move 或 reparent**（实测模型会拿 update 传 parent_id，结果「没有可更新的字段」而白跑一轮）。',
        '· move：移动节点（整棵子树跟随）。parent_id 省略=只调排序、不动父节点；null=移到顶层；给 id=挂过去。成环/父节点不存在会被拒。',
        '· reparent：子树整体改挂；mode=children_only 表示把直接子节点拍平到新父节点、自身不动。',
        '· split：**把正文过长的节点切成多个子节点**，原节点变空壳容器（标题/标签/复习进度/挂载题目/关系保留，正文清空）。' +
          'segments 共用一个数组、每段 {title, marker?, split_at?, content?}——title 必填，内容来源三选一，marker 最稳。' +
          '一次可切多刀；分割点非法时一个节点都不建。详见 akg_split_knowledge。',
        '· delete：软删除（直接子节点上提到祖父）。dry_run:true 只预检不删；migrate_relations_to 先迁关系再删。',
        '· batch：批量执行多个 op 并逐项返回（支持 $ref 引用前序新建出的 id；题目 op 用 question_ 前缀）。',
        '· import：把 Markdown/文本交给 AI 拆解为原子知识树并入库。',
        '正文用 Markdown，公式 $...$ 或 $$...$$。',
      ),
      actions: {
        create: 'akg_create_knowledge',
        update: 'akg_update_knowledge',
        move: 'akg_move_knowledge',
        reparent: 'akg_reparent_subtree',
        split: 'akg_split_knowledge',
        delete: 'akg_delete_knowledge',
        batch: 'akg_batch',
        import: 'akg_import_knowledge',
      },
    }),
    buildMergedTool({
      name: 'akg_knowledge_query',
      description: d(
        '读取知识图谱（只读）。按 action 选择：',
        '· tree（看结构首选）：骨架树，只含标题/层级/子节点数/标签，不含正文。depth(默认2，0=不限) / children(默认20，0=不限) / filter(标题关键词) / root_id(从某节点起) / format(text|json)。',
        '· skeleton：扁平列全图谱（id/标题/父节点/标签/正文长度），无正文。',
        '· detail：单点完整正文（不截断）+ 关联关系 + 标签 + 直接子节点 {id,title} + md_check。要正文用它。',
        '· neighborhood：祖先链 + 自身 + 一层子节点（无正文），看「挂在哪个分支、下面挂了什么」。',
        '· path：到根的面包屑（标题+id）。',
        '· list：扁平全量，含完整正文（很大，仅在确实要全文时用）；可 limit。',
        '· feed：时间倒序卡片（标题+路径+摘要+标签，无正文）；limit/offset/sort/exclude_orphans。',
        '· search：向量语义搜知识点（需 embedding）。',
        '· search_references：按参考文献字面检索（与语义 search 不同）。',
        '树里 (N) 是子节点总数，… 表示该分支被截断、还有没列出的。',
      ),
      actions: {
        tree: 'akg_knowledge_tree',
        skeleton: 'akg_knowledge_skeleton',
        detail: 'akg_knowledge_detail',
        neighborhood: 'akg_knowledge_neighborhood',
        path: 'akg_knowledge_path',
        list: 'akg_list_knowledge',
        feed: 'akg_discover_feed',
        search: 'akg_search',
        search_references: 'akg_search_references',
      },
    }),
    buildMergedTool({
      name: 'akg_knowledge_history',
      write: true,
      description: d(
        '知识点历史版本。action：revisions（版本列表，最近优先，含快照）/ rollback（回滚到指定版本；回滚前会先存当前状态）。',
      ),
      actions: {
        revisions: 'akg_knowledge_revisions',
        rollback: 'akg_rollback_knowledge',
      },
    }),
    buildMergedTool({
      name: 'akg_tag',
      write: true,
      description: d(
        '标签。action：create（建分层标签，name 必填，parent_tag_id 可选）/ tree（标签树）。',
      ),
      actions: {
        create: 'akg_create_tag',
        tree: 'akg_tag_tree',
      },
    }),
    buildMergedTool({
      name: 'akg_question',
      write: true,
      description: d(
        '习题增删改查。按 action 选择：',
        '· create：建题并关联知识点（多对多）。格式约定：content 只放题干（选项不要写进题干）；options 每项只填内容、不带 A. 前缀；answer 填选项字母（单选 A / 多选 ABC）或 对/错 或参考答案。analyses=一题多解，sub_questions=一题多问（此时 content 只放公共题干）。写完回 md_check。',
        '· detail：读单题全字段——改题前先读（update 是 PATCH，但 analyses/sub_questions/options 都是整体替换）。',
        '· update：PATCH 更新；analyses/sub_questions/options 整体替换。',
        '· delete：软删除（并清理作答历史/评论/向量索引）。',
        '· list：列题。knowledge_id+subtree:true 递归含子孙节点的题；source/since/until 过滤；mode=summary 只回定位摘要；limit 防刷屏。',
        '· revisions / rollback：某题历史版本与回滚。',
        '· summary：生成 AI 一句话考点概述。',
        '· search：向量语义搜题。',
        '· similar：录入前查重，返回相似题候选。',
        '· attempts：某题作答历史。',
      ),
      actions: {
        create: 'akg_create_question',
        detail: 'akg_question_detail',
        update: 'akg_update_question',
        delete: 'akg_delete_question',
        list: 'akg_list_questions',
        revisions: 'akg_question_revisions',
        rollback: 'akg_rollback_question',
        summary: 'akg_generate_question_summary',
        search: 'akg_question_search',
        similar: 'akg_similar_questions',
        attempts: 'akg_question_attempts',
      },
    }),
    buildMergedTool({
      name: 'akg_quiz',
      write: true,
      description: d(
        '练习作答与错题。action：answer（作答并批改：客观题自动判分、答错进错题集；question_id+answer 必填）/ draw（按 knowledge_ids 随机抽题）/ wrong_set（错题集）。',
      ),
      actions: {
        answer: 'akg_quiz_answer',
        draw: 'akg_draw_questions',
        wrong_set: 'akg_wrong_set',
      },
    }),
    buildMergedTool({
      name: 'akg_review',
      write: true,
      description: d(
        '复习与掌握度。action：answer（对知识点直接打 SM-2 分：knowledge_id+grade 0-5）/ due（到期复习队列）/ complete（把某条复习项标记完成）/ progress（全库聚合掌握度 0-100）/ weak_points（薄弱知识点）。',
      ),
      actions: {
        answer: 'akg_answer',
        due: 'akg_due_reviews',
        complete: 'akg_complete_review',
        progress: 'akg_progress',
        weak_points: 'akg_weak_points',
      },
    }),
    buildMergedTool({
      name: 'akg_relation',
      write: true,
      description: d(
        '知识点之间的关系。按 action：',
        '· create：建一条关系（source_id+target_id 必填）。方向：source→target 读作「source 是 target 的前置/依据」。relation_type: prerequisite(前置)/related(相关)/confusable(易混)，默认 related。同向同类型幂等。',
        '· create_many：批量建关系（relations 数组，单事务逐项返回）。',
        '· update：改一条关系（relation_id 必填；只改传入字段）。',
        '· delete：删一条关系（返回被删快照）。',
        '· migrate：把某节点全部关系改指向另一节点（from_id+to_id）。',
        '· auto_link：按语义把某知识点与相近题目自动关联（knowledge_id）。',
      ),
      actions: {
        create: 'akg_create_relation',
        create_many: 'akg_create_relations',
        update: 'akg_update_relation',
        delete: 'akg_delete_relation',
        migrate: 'akg_migrate_relations',
        auto_link: 'akg_auto_link',
      },
    }),
    buildMergedTool({
      name: 'akg_draft',
      write: true,
      description: d(
        '草稿/缓存区（未处理的原始材料）。action：create（存入原始材料，content 必填）/ list（可 status:active|archived）/ get（读全文）/ update / process（固定模型 AI 拆解为知识树入库）/ publish（整篇发布为单个知识点）/ archive / unarchive / delete。除 create、list 外都需 draft_id。',
      ),
      actions: {
        create: 'akg_draft_create',
        list: 'akg_draft_list',
        get: 'akg_draft_get',
        update: 'akg_draft_update',
        process: 'akg_draft_process',
        publish: 'akg_draft_publish',
        archive: 'akg_draft_archive',
        unarchive: 'akg_draft_unarchive',
        delete: 'akg_draft_delete',
      },
    }),
    buildMergedTool({
      name: 'akg_comment',
      write: true,
      description: d(
        '模拟学生评论区。action：list（列评论，需 target_type:knowledge|question + target_id）/ generate（AI 生成挑刺评论）/ add（人工新增）/ update（采纳=status:adopted）/ delete（需 comment_id）。',
      ),
      actions: {
        list: 'akg_comment_list',
        generate: 'akg_comment_generate',
        add: 'akg_comment_add',
        update: 'akg_comment_update',
        delete: 'akg_comment_delete',
      },
    }),
    buildMergedTool({
      name: 'akg_ingest',
      write: true,
      description: d(
        '统一录入编排（知识点 + 题目一条链）。按 action：',
        '· prepare：解析材料出计划，**只读不写库**。token/file/plan 三选一，parent_id 必填，可给 chapter/sections 限定范围。',
        '· commit：把 prepare 返回的 plan 落库并挂题，**会写库**；paper=false 时题进散题池。',
        '典型用法：先 prepare → 人读 plan → 再 commit（把 prepare 的 plan 与 source_hash 原样传回）。',
      ),
      actions: {
        prepare: 'akg_ingest_prepare',
        commit: 'akg_ingest_commit',
      },
    }),
    buildMergedTool({
      name: 'akg_misc',
      write: true,
      description: d(
        '低频维护动作。action：record_read（记录一次知识点阅读，knowledge_id）/ reindex（重建全部知识点向量索引）/ reindex_questions（重建全部题目向量索引）。',
      ),
      actions: {
        record_read: 'akg_record_read',
        reindex: 'akg_reindex',
        reindex_questions: 'akg_reindex_questions',
      },
    }),
  ]

  /** 构建 MCP 服务器实例（可注入以便测试）。 */

  return { legacy: LEGACY_TOOLS, tools: TOOLS }
}

