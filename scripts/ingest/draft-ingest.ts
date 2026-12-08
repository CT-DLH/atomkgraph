// 草稿区录入流水线（R49）CLI。
//
//   create   从文件/文本建草稿
//   extract  材料 → 候选知识点（写 draft_node，不碰知识库）
//   locate   逐条定位（检索 → 看邻居 → 模型判定），写回 draft_node
//   nodes    看候选清单和定位结果
//   apply    落库（--dry 预演）
//   batch    看批次
//   rollback 整批撤销
//
// 和 know-ingest 的分工：那个是「整本书按目录抽取」，走章节/习题/答案；
// 这个是「一段材料 → 若干候选 → 逐条定位」，人在中间可以改草稿。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, type DB } from '../../packages/core/src/db/connection.js'
import { DraftRepository } from '../../packages/core/src/repositories/draft-repo.js'
import { DraftNodeRepository } from '../../packages/core/src/repositories/draft-node-repo.js'
import { ApplyBatchRepository } from '../../packages/core/src/repositories/apply-batch-repo.js'
import { DraftLocateService, type LocateHit } from '../../packages/core/src/services/draft-locate-service.js'
import { SearchService, type StaleReport } from '../../packages/core/src/services/search-service.js'
import { SettingsService } from '../../packages/core/src/services/settings-service.js'
import { createEmbedder } from '../../packages/core/src/llm/embedding-provider.js'

const argv = process.argv.slice(2)
const cmd = argv[0] ?? ''
const rest = argv.slice(1)

function flag(name: string): boolean {
  return rest.includes(`--${name}`)
}
function opt(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : undefined
}
function num(name: string, dflt: number): number {
  const v = opt(name)
  const n = v === undefined ? Number.NaN : Number(v)
  return Number.isFinite(n) ? n : dflt
}
function need(name: string): string {
  const v = opt(name)
  if (!v) {
    console.error(`缺少 --${name}`)
    process.exit(1)
  }
  return v
}
function usage(): never {
  console.log(
    [
      '用法：',
      '  draft-ingest create --file <path> | --text <str> [--title <t>]',
      '  draft-ingest extract --draft <id> [--chunk 3500]',
      '  draft-ingest locate  --draft <id> [--top-k 6] [--concurrency 3] [--no-search] [--redo]',
      '                       [--no-reindex]（默认自动补过期索引）[--allow-stale]（在旧索引上强行跑）',
      '  draft-ingest reindex [--all] [--limit N]   默认只补未索引/过期的，--all 全量重建',
      '  draft-ingest nodes   --draft <id> [--status pending|located|applied|rejected]',
      '  draft-ingest apply   --draft <id> [--dry] [--source draft]',
      '  draft-ingest batch   [--limit 20]',
      '  draft-ingest consistency --batch <id> [--apply]   # 建完回改旧节点指代',
      '  draft-ingest rollback --batch <id> [--dry]',
      '通用：--db <path>（默认 apps/server/data/atomkgraph.db）',
    ].join('\n'),
  )
  process.exit(0)
}

/** 尽量接上语义检索；没配 embedding key 时降级为标题字面召回，并明确告知。 */
function makeSearch(db: DB): {
  search?: (q: string, n: number) => Promise<LocateHit[]>
  note: string
  reindexAll?: () => Promise<number>
  reindexStale?: (opts?: {
    limit?: number
  }) => Promise<{ nodes: number; chunks: number; remaining: number }>
  staleReport?: () => StaleReport
  indexMany?: (ids: string[]) => Promise<number>
} {
  try {
    const settings = new SettingsService(db)
    const s = settings.get().embedding
    const embedder = createEmbedder(s, settings.resolveApiKey(s))
    const svc = new SearchService(db, (text, role) => embedder.embed(text, role))
    return {
      search: async (q, n) => {
        const hits = await svc.search(q, n)
        // SearchHit 只有 distance，没有 breadcrumb（那是 MCP 层补的），
        // 这里先只给 id + 标题——层级信息靠后面的 neighborhood 补
        return hits.map((h) => ({ knowledge_id: h.knowledge_id, title: h.title }))
      },
      reindexAll: () => svc.reindexAll(),
      reindexStale: (o) => svc.reindexStale(o),
      staleReport: () => svc.staleReport(),
      indexMany: (ids) => svc.indexMany(ids),
      note: '语义检索已接入',
    }
  } catch (e) {
    return { search: undefined, note: `语义检索不可用（${(e as Error).message}），改用标题字面召回` }
  }
}

// 索引新鲜度的判断统一在 `SearchService.staleReport()` 里：它比「数 vec_map 有没有行」更准，
// 能区分「从未索引」和「索引后正文改过」，也不会把空正文节点永久算作未索引。

async function main(): Promise<void> {
  if (!cmd || cmd === '-h' || cmd === '--help') usage()
  // 脚本不走 server 的 env 加载：不手动 load，LLM key 是空的（表现为 mock 响应）
  try {
    process.loadEnvFile(join(process.cwd(), '.env'))
  } catch {
    console.warn('（没有 .env，按现有环境变量跑）')
  }
  const dbPath = opt('db') ?? join(process.cwd(), 'apps/server/data/atomkgraph.db')
  const db = openDatabase(dbPath)
  const drafts = new DraftRepository(db)
  const nodes = new DraftNodeRepository(db)
  const batches = new ApplyBatchRepository(db)
  const svc = new DraftLocateService(db)

  if (cmd === 'create') {
    const file = opt('file')
    const text = file ? readFileSync(file, 'utf8') : opt('text')
    if (!text || !text.trim()) {
      console.error('需要 --file 或 --text')
      process.exit(1)
    }
    const d = drafts.create({ content: text, ...(opt('title') ? { title: opt('title')! } : {}) })
    console.log(`草稿已建：${d.draft_id}（${text.length} 字）`)
    return
  }

  if (cmd === 'extract') {
    const id = need('draft')
    let last = ''
    const list = await svc.extract(id, {
      chunkSize: num('chunk', 3500),
      onProgress: (m) => {
        if (m !== last) console.log(`  ${m}`)
        last = m
      },
    })
    console.log(`\n拆出 ${list.length} 条候选：`)
    for (const n of list) console.log(`  [${n.seq}] ${n.title}（${n.content.length} 字）`)
    console.log('\n下一步：draft-ingest locate --draft ' + id)
    return
  }

  if (cmd === 'reindex') {
    const { reindexAll, reindexStale, staleReport, note } = makeSearch(db)
    if (!reindexAll || !reindexStale || !staleReport) {
      console.error(note)
      process.exit(1)
    }
    const rep = staleReport()
    if (flag('all')) {
      console.log(
        `${note}；全量重建（未索引 ${rep.unindexed.length} / 已过期 ${rep.outdated.length}）…`,
      )
      const n = await reindexAll()
      console.log(`索引已全量重建：${n} 块`)
      return
    }
    if (rep.total === 0) {
      console.log('索引已是最新（没有未索引或过期的知识点）')
      return
    }
    console.log(
      `${note}；需重建 ${rep.total} 个（未索引 ${rep.unindexed.length} / 已过期 ${rep.outdated.length}）…`,
    )
    const show = [...rep.unindexed, ...rep.outdated]
    for (const s of show.slice(0, 20)) {
      console.log(`  ${s.reason === 'unindexed' ? '未索引' : '已过期'}  ${s.title}`)
    }
    if (show.length > 20) console.log(`  …还有 ${show.length - 20} 个`)
    const lim = num('limit', 0)
    const r = await reindexStale(lim > 0 ? { limit: lim } : {})
    console.log(
      `增量重建完成：${r.nodes} 个知识点 / ${r.chunks} 块` +
        (r.remaining ? `，还剩 ${r.remaining} 个（--limit 截断）` : ''),
    )
    return
  }

  if (cmd === 'locate') {
    const id = need('draft')
    if (flag('redo')) {
      const n = nodes.resetLocated(id)
      console.log(`已把 ${n} 条已定位的重置为待定位（applied 的不动）`)
    }
    const made = makeSearch(db)
    const search = flag('no-search') ? undefined : made.search
    const note = flag('no-search') ? '按 --no-search 关闭检索' : made.note
    console.log(note)
    if (search && made.staleReport && made.reindexStale) {
      const rep = made.staleReport()
      const brief = `未索引 ${rep.unindexed.length} / 已过期 ${rep.outdated.length}`
      if (rep.total > 0 && flag('allow-stale')) {
        console.warn(
          `⚠ ${rep.total} 个知识点索引过期（${brief}），按 --allow-stale 继续——` +
            `检索会漏掉它们，表现为「明明库里有，模型却判 create」`,
        )
      } else if (rep.total > 0 && flag('no-reindex')) {
        console.warn(
          `⚠ ${rep.total} 个知识点索引过期（${brief}）` +
            `\n  先跑：draft-ingest reindex` +
            `\n  （不加 --no-reindex 时 locate 会自动补；要强行在旧索引上跑加 --allow-stale）`,
        )
        process.exit(2)
      } else if (rep.total > 0) {
        console.log(`索引过期 ${rep.total} 个（${brief}），先自动补齐…`)
        const r = await made.reindexStale()
        console.log(
          `  已补 ${r.nodes} 个 / ${r.chunks} 块` +
            (r.remaining ? `，还剩 ${r.remaining} 个` : ''),
        )
      }
    }
    const r = await svc.locate(id, {
      ...(search ? { search } : {}),
      topK: num('top-k', 6),
      concurrency: num('concurrency', 3),
      onProgress: (m) => console.log(`  ${m}`),
    })
    console.log(
      `\n定位 ${r.located}/${r.total}：create ${r.counts.create} / update ${r.counts.update} / link ${r.counts.link} / skip ${r.counts.skip}`,
    )
    for (const w of r.warnings) console.log(`  ⚠ ${w}`)
    if (r.located === 0 && r.warnings.length) {
      console.error('\n一条都没定位成功，先解决上面的报错')
      process.exit(1)
    }
    console.log('\n复查：draft-ingest nodes --draft ' + id)
    return
  }

  if (cmd === 'nodes') {
    const id = need('draft')
    const status = opt('status') as 'pending' | 'located' | 'applied' | 'rejected' | undefined
    const list = nodes.findByDraft(id, status)
    if (list.length === 0) {
      console.log('（没有候选）')
      return
    }
    for (const n of list) {
      const target = n.target_id ? ` → ${n.target_id}` : ''
      const parent = n.parent_id ? ` @${n.parent_id}` : ''
      console.log(`[${n.seq}] ${n.status} ${n.action}${target}${parent} ${n.title}`)
      if (n.reason) console.log(`      ${n.reason}`)
    }
    console.log(`\n共 ${list.length} 条：` + JSON.stringify(nodes.countByDraft(id)))
    return
  }

  if (cmd === 'apply') {
    const id = need('draft')
    const dry = flag('dry')
    const r = svc.apply(id, { dryRun: dry, source: opt('source') ?? 'draft', note: opt('note') ?? '' })
    console.log(
      `${dry ? '（预演）' : ''}批次 ${r.batch.batch_id}：新建 ${r.created.length} / 更新 ${r.updated.length} / 连边 ${r.linked} / 跳过 ${r.skipped}`,
    )
    if (dry) return
    if (r.created.length > 0) {
      console.log('核对旧节点指代：draft-ingest consistency --batch ' + r.batch.batch_id)
    }
    console.log('撤销：draft-ingest rollback --batch ' + r.batch.batch_id)
    // 落库后立刻把这一批写进向量索引：脚本走 repo 直接写库，绕过了 server 的写后自动索引，
    // 不补这一步索引就静默变旧，下一次 locate 直接把已有节点判成 create。
    const ids = [...r.created, ...r.updated]
    const { indexMany, note } = makeSearch(db)
    if (!indexMany) {
      console.warn(`索引未同步：${note}\n  配好 embedding 后跑：draft-ingest reindex`)
      return
    }
    if (ids.length === 0) return
    try {
      const n = await indexMany(ids)
      console.log(`索引已同步：${ids.length} 个知识点 / ${n} 块`)
    } catch (e) {
      console.warn(`索引同步失败（不影响已落库的数据）：${(e as Error).message}\n  之后跑：draft-ingest reindex`)
    }
    return
  }

  if (cmd === 'consistency') {
    const id = need('batch')
    const doApply = flag('apply')
    const r = await svc.consistency(id, { apply: doApply, limit: num('limit', 0) || undefined })
    if (r.scanned === 0) {
      console.log('（这个批次没有新建节点，无需核对）')
      return
    }
    console.log(`扫描新节点 ${r.scanned} 个，找到 ${r.mentions} 处提到它们的说法`)
    console.log(`建议改 ${r.proposals.length} 处 / 未采纳 ${r.rejected.length} 条`)
    if (r.proposals.length === 0) {
      // 「模型觉得不用改」和「模型压根没按格式回」输出长得一模一样，不能不分
      for (const x of r.rejected) console.log(`  ！${x.title}：${x.reason}`)
    }
    if (r.proposals.length > 0) {
      console.log('\n改动清单：')
      for (const [i, p] of r.proposals.entries()) {
        console.log(`\n${i + 1}. 《${p.title}》(${p.knowledge_id})`)
        console.log(`   - ${p.old}`)
        console.log(`   + ${p.next}`)
        console.log(`   理由：${p.reason}`)
      }
    }
    if (r.rejected.length > 0) {
      console.log(`\n未采纳 ${r.rejected.length} 条（模型提议但校验没过）：`)
      for (const x of r.rejected) console.log(`  《${x.title}》：${x.reason}`)
    }
    if (!doApply) {
      if (r.proposals.length > 0) console.log('\n（只报告。确认后加 --apply 才会写库）')
      return
    }
    if (r.writeSkipped.length > 0) {
      console.log(`\n⚠ ${r.writeSkipped.length} 条过校验但没写进去（正文在两次检查之间变了）：`)
      for (const x of r.writeSkipped) console.log(`  《${x.title}》：${x.reason}`)
    }
    console.log(`\n建议 ${r.proposals.length} 处，实际写入 ${r.applied} 处` + (r.batch ? ` → 批次 ${r.batch.batch_id}` : ''))
    if (!r.batch) return
    const cbid = r.batch.batch_id
    console.log('撤销：draft-ingest rollback --batch ' + cbid)
    const ids = r.proposals.map((p) => p.knowledge_id)
    if (ids.length === 0) return
    const { indexMany, note: nNote } = makeSearch(db)
    if (!indexMany) {
      console.warn(`索引未同步：${nNote}\n  配好 embedding 后跑：draft-ingest reindex`)
      return
    }
    try {
      const n = await indexMany(ids)
      console.log(`索引已同步：${ids.length} 个知识点 / ${n} 块`)
    } catch (e) {
      console.warn(`索引同步失败（不影响已入库内容）：${(e as Error).message}`)
    }
    return
  }

  if (cmd === 'batch') {
    const list = batches.findRecent(num('limit', 20))
    if (list.length === 0) {
      console.log('（还没有批次）')
      return
    }
    for (const b of list) {
      const rb = b.rolled_back_at ? ` 已回滚@${b.rolled_back_at}` : ''
      console.log(`${b.batch_id}  ${b.create_time}  ${b.source}  ${JSON.stringify(b.stats)}${rb}`)
    }
    return
  }

  if (cmd === 'rollback') {
    const id = need('batch')
    const r = svc.rollback(id, { dryRun: flag('dry') })
    if (!r.batch) {
      console.error('批次不存在')
      process.exit(1)
    }
    console.log(
      `${flag('dry') ? '（预演）' : ''}撤销完成：软删 ${r.deleted.length} 个 / 还原 ${r.restored.length} 个 / 已不存在 ${r.missing.length} 个`,
    )
    return
  }

  usage()
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(() => {
    // 保持进程干净退出；openDatabase 是单例，这里不主动关，避免影响同一进程内其它调用
  })
