#!/usr/bin/env node
// AtomKGraph CLI —— 薄客户端
// 架构约定：不直连数据库，全部经 HTTP API 调 server（默认 http://127.0.0.1:3939）。
// 供网页端 AI / 终端直接操作知识库。零第三方依赖。

import { readFileSync } from 'node:fs'

const BASE = process.env.AKG_API_BASE ?? 'http://127.0.0.1:3939'

// ---------- 参数解析 ----------
interface Args {
  _: string[]
  flags: Record<string, string | boolean>
}

function parseArgs(argv: string[]): Args {
  const _: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      _.push(a)
    }
  }
  return { _, flags }
}

// ---------- HTTP ----------
class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch (e) {
    throw new Error(
      `无法连接后端 ${BASE}：${(e as Error).message}\n` +
        `请先启动：pnpm --filter @atomkgraph/server dev`,
    )
  }
  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `HTTP ${res.status}`)
  return data as T
}

// ---------- 输出 ----------
function out(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

function need(flags: Record<string, string | boolean>, key: string): string {
  const v = flags[key]
  if (typeof v !== 'string' || v.length === 0) throw new Error(`缺少必填参数 --${key}`)
  return v
}

function opt(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key]
  return typeof v === 'string' ? v : undefined
}

function num(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = opt(flags, key)
  if (v === undefined) return undefined
  const n = Number(v)
  if (Number.isNaN(n)) throw new Error(`--${key} 必须是数字`)
  return n
}

/** 把扁平知识点数组渲染成缩进树（--human 时使用）。 */
function renderTree(nodes: any[], depth = 0): string {
  let s = ''
  for (const n of nodes) {
    const k = n.knowledge ?? n
    const mark = k.edit_count === 0 ? ' (未审)' : ''
    s += `${'  '.repeat(depth)}- ${k.title}${mark}  [${k.knowledge_id}]\n`
    if (n.children?.length) s += renderTree(n.children, depth + 1)
  }
  return s
}

// ---------- 帮助 ----------
const HELP = `AtomKGraph CLI (akg)  —  经 HTTP API 操作知识库

后端地址：AKG_API_BASE（默认 ${BASE}）

知识库：
  akg health                            检查后端是否可用
  akg tree [--root <id>] [--human]      树视图（默认 JSON）
  akg list                              全部知识点（扁平）
  akg get <id>                          详情（含关联与标签）
  akg path <id>                         面包屑（到根的路径）
  akg add --title T [--parent P] [--content C]
            [--type mechanism|derivation|fact|argument|skill]
            [--difficulty 0-1] [--weight N] [--tags id1,id2]
  akg update <id> [--title T] [--content C] [--difficulty N] [--weight N]
  akg rm <id>                           软删除
  akg import <file.md> [--parent P] [--tags id1,id2]
                                        导入 Markdown，AI 拆解为原子知识点树入库

学习 / 复习：
  akg answer <id> --grade 0-5 [--question qid] [--duration 秒]
  akg due [--limit 50]                  到期复习队列
  akg done <queueId>                    标记复习完成
  akg progress                          全部节点聚合掌握度
  akg weak                              薄弱知识点
  akg search <query> [--limit N]        向量语义搜索（需 embedding key）
  akg reindex                           重建向量索引（需 embedding key）

标签 / 题目 / 关系：
  akg tag-add --name N [--parent P] [--desc D]
  akg tag-tree                          标签树
  akg q-add --content C [--relate id1,id2] [--answer A] [--type single]
  akg rel-add --from A --to B [--type prerequisite|related|confusable]

题库练习：
  akg quiz-answer <questionId> --answer A [--duration 秒]   作答批改（自动更新掌握度）
  akg wrong-set                          错题集
  akg draw --knowledge id1,id2 [--count N] [--min-score-rate 0-1]  随机抽题

示例：
  akg add --title "操作系统" --type mechanism
  akg answer kn_abc --grade 5
  akg tree --human
`

// ---------- 主入口 ----------
async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  const { _, flags } = parseArgs(argv.slice(1))

  if (!cmd || cmd === 'help' || flags.help) {
    process.stdout.write(HELP)
    return
  }

  switch (cmd) {
    case 'health':
      return out(await call('GET', '/health'))

    // ---- 知识库 ----
    case 'list':
      return out(await call('GET', '/api/knowledge'))

    case 'tree': {
      const root = opt(flags, 'root')
      const data = await call<any[]>(
        'GET',
        `/api/knowledge/tree${root ? `?rootId=${encodeURIComponent(root)}` : ''}`,
      )
      if (flags.human) process.stdout.write(renderTree(data))
      else out(data)
      return
    }

    case 'get': {
      if (!_[0]) throw new Error('用法：akg get <id>')
      return out(await call('GET', `/api/knowledge/${encodeURIComponent(_[0])}`))
    }

    case 'path': {
      if (!_[0]) throw new Error('用法：akg path <id>')
      return out(await call('GET', `/api/knowledge/${encodeURIComponent(_[0])}/path`))
    }

    case 'add': {
      const tags = opt(flags, 'tags')
      const body: Record<string, unknown> = { title: need(flags, 'title') }
      const p = opt(flags, 'parent')
      if (p) body.parent_id = p
      const c = opt(flags, 'content')
      if (c) body.content = c
      const t = opt(flags, 'type')
      if (t) body.knowledge_type = t
      const d = num(flags, 'difficulty')
      if (d !== undefined) body.difficulty = d
      const w = num(flags, 'weight')
      if (w !== undefined) body.weight = w
      if (tags) body.tag_ids = tags.split(',').map((s) => s.trim()).filter(Boolean)
      return out(await call('POST', '/api/knowledge', body))
    }

    case 'update': {
      const id = _[0]
      if (!id) throw new Error('用法：akg update <id> [--title T] [--content C] ...')
      const body: Record<string, unknown> = {}
      for (const k of ['title', 'content'] as const) {
        const v = opt(flags, k)
        if (v !== undefined) body[k] = v
      }
      for (const k of ['difficulty', 'weight'] as const) {
        const v = num(flags, k)
        if (v !== undefined) body[k] = v
      }
      return out(await call('PATCH', `/api/knowledge/${encodeURIComponent(id)}`, body))
    }

    case 'rm':
      if (!_[0]) throw new Error('用法：akg rm <id>')
      return out(await call('DELETE', `/api/knowledge/${encodeURIComponent(_[0])}`))

    case 'import': {
      const file = _[0]
      if (!file) throw new Error('用法：akg import <file.md> [--parent P] [--tags id1,id2]')
      const text = readFileSync(file, 'utf-8')
      const body: Record<string, unknown> = { text, source: 'import' }
      const p = opt(flags, 'parent')
      if (p) body.parent_id = p
      const tags = opt(flags, 'tags')
      if (tags) body.tag_ids = tags.split(',').map((s) => s.trim()).filter(Boolean)
      return out(await call('POST', '/api/import', body))
    }

    // ---- 学习 / 复习 ----
    case 'answer': {
      const id = _[0]
      if (!id) throw new Error('用法：akg answer <id> --grade 0-5')
      const body: Record<string, unknown> = { grade: num(flags, 'grade') ?? 0 }
      const q = opt(flags, 'question')
      if (q) body.questionId = q
      const dur = num(flags, 'duration')
      if (dur !== undefined) body.duration = dur
      return out(await call('POST', `/api/knowledge/${encodeURIComponent(id)}/answer`, body))
    }

    case 'due': {
      const lim = num(flags, 'limit')
      return out(await call('GET', `/api/review/due${lim ? `?limit=${lim}` : ''}`))
    }

    case 'done':
      if (!_[0]) throw new Error('用法：akg done <queueId>')
      return out(await call('POST', `/api/review/${encodeURIComponent(_[0])}/complete`))

    case 'progress':
      return out(await call('GET', '/api/progress'))

    case 'weak':
      return out(await call('GET', '/api/weak-points'))

    case 'search': {
      const q = _[0]
      if (!q) throw new Error('用法：akg search <query> [--limit N]')
      const lim = num(flags, 'limit')
      return out(
        await call('GET', `/api/search?q=${encodeURIComponent(q)}${lim ? `&limit=${lim}` : ''}`),
      )
    }

    case 'reindex':
      return out(await call('POST', '/api/search/reindex'))

    // ---- 标签 / 题目 / 关系 ----
    case 'tag-add': {
      const body: Record<string, unknown> = { name: need(flags, 'name') }
      const p = opt(flags, 'parent')
      if (p) body.parent_tag_id = p
      const d = opt(flags, 'desc')
      if (d) body.description = d
      return out(await call('POST', '/api/tags', body))
    }

    case 'tag-tree':
      return out(await call('GET', '/api/tags/tree'))

    case 'q-add': {
      const body: Record<string, unknown> = { content: need(flags, 'content') }
      const rel = opt(flags, 'relate')
      if (rel) body.relate_knowledge_ids = rel.split(',').map((s) => s.trim()).filter(Boolean)
      const a = opt(flags, 'answer')
      if (a) body.answer = a
      const t = opt(flags, 'type')
      if (t) body.type = t
      const an = opt(flags, 'analysis')
      if (an) body.analysis = an
      return out(await call('POST', '/api/questions', body))
    }

    case 'rel-add': {
      const body: Record<string, unknown> = {
        source_id: need(flags, 'from'),
        target_id: need(flags, 'to'),
      }
      const t = opt(flags, 'type')
      if (t) body.relation_type = t
      return out(await call('POST', '/api/relations', body))
    }

    // ---- 题库练习 ----
    case 'quiz-answer': {
      const id = _[0]
      if (!id) throw new Error('用法：akg quiz-answer <questionId> --answer A [--duration 秒]')
      const body: Record<string, unknown> = { question_id: id, answer: need(flags, 'answer') }
      const dur = num(flags, 'duration')
      if (dur !== undefined) body.duration = dur
      return out(await call('POST', '/api/quiz/answer', body))
    }

    case 'wrong-set':
      return out(await call('GET', '/api/quiz/wrong-set'))

    case 'draw': {
      const ids = need(flags, 'knowledge')
      const body = new URLSearchParams()
      body.set('knowledgeIds', ids)
      const c = num(flags, 'count')
      if (c !== undefined) body.set('count', String(c))
      const msr = num(flags, 'min-score-rate')
      if (msr !== undefined) body.set('minScoreRate', String(msr))
      return out(await call('GET', `/api/quiz/draw?${body.toString()}`))
    }

    default:
      process.stderr.write(`未知命令：${cmd}\n\n`)
      process.stdout.write(HELP)
      process.exitCode = 2
  }
}

main().catch((err) => {
  const msg = err instanceof ApiError ? `后端返回 ${err.status}：${err.message}` : (err as Error).message
  process.stderr.write(`错误：${msg}\n`)
  process.exitCode = 1
})
