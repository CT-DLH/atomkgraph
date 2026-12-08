// 集成验证：删除知识点时自动处置挂载的题目关联。
// 三种场景：① 只挂本节点→改挂父节点 ② 顶层/无父→变未关联 ③ 还挂别的节点→只删本节点边。
// dry_run 只规划不写库。用内存库，不联网、不烧 LLM 配额。
//
// 跑法：node node_modules/tsx/dist/cli.mjs scripts/verify-delete-relink.ts
import { openDatabase, closeDatabase, type DB } from '../packages/core/src/db/connection.js'
import { KnowledgeService } from '../packages/core/src/services/knowledge-service.js'
import { QuestionRepository } from '../packages/core/src/repositories/question-repo.js'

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
const questions = new QuestionRepository(db)

/** 建节点并返回 id。 */
function node(title: string, parentId: string | null = null): string {
  return knowledge.create({ title, parent_id: parentId }).knowledge_id
}

/** 建题并挂到给定知识点（走关联表）。 */
function question(content: string, knowledgeIds: string[]): string {
  return questions.create({ type: 'single', content, relate_knowledge_ids: knowledgeIds }).question_id
}

function links(qid: string): string[] {
  return questions.liveKnowledgeIds(qid)
}

async function main() {
  console.log('\n[1] 只挂本节点 → 改挂父节点')
  {
    const parent = node('父节点')
    const child = node('待删节点', parent)
    const q = question('只挂在待删节点上的题', [child])
    assert(links(q).join(',') === child, '[1] 初始：题目只挂待删节点')

    // dry_run：只规划不写库
    const dry = knowledge.remove(child, { dryRun: true })
    assert(dry.ok === true, '[1] dry_run ok')
    assert(dry.question_reassign?.total === 1, `[1] dry_run 统计 1 道题（${dry.question_reassign?.total}）`)
    assert(
      dry.question_reassign?.relinked[0]?.to_knowledge_id === parent,
      '[1] dry_run 规划：改挂父节点',
    )
    assert(links(q).join(',') === child, '[1] dry_run 后关联未变（未写库）')
    assert(
      (db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(child) as { deleted_at: string | null }).deleted_at === null,
      '[1] dry_run 后节点未被删',
    )

    // 真实删除
    const r = knowledge.remove(child)
    assert(r.ok === true, '[1] 真实删除 ok（挂题不再阻止删除）')
    assert(r.question_reassign?.relinked.length === 1, '[1] 返回方案：1 道改挂')
    assert(links(q).join(',') === parent, `[1] 题目已改挂父节点（现在挂 ${links(q)}）`)
    assert(
      (db.prepare('SELECT deleted_at FROM knowledge WHERE knowledge_id=?').get(child) as { deleted_at: string | null }).deleted_at !== null,
      '[1] 节点已软删',
    )
    // JSON 兜底字段同步
    const qRow = db.prepare('SELECT relate_knowledge_ids FROM question WHERE question_id=?').get(q) as { relate_knowledge_ids: string }
    assert(JSON.parse(qRow.relate_knowledge_ids).includes(parent), '[1] relate_knowledge_ids JSON 已同步')
  }

  console.log('\n[2] 顶层节点（无父）→ 题目变未关联')
  {
    const root = node('顶层待删节点')
    const q = question('只挂在顶层节点上的题', [root])
    const r = knowledge.remove(root)
    assert(r.ok === true, '[2] 顶层节点删除 ok')
    assert(r.question_reassign?.unlinked.includes(q) === true, '[2] 方案：1 道变未关联')
    assert(links(q).length === 0, `[2] 题目已无关联（现在 ${links(q).length} 条）`)
    assert(r.question_reassign?.relinked.length === 0, '[2] 没有改挂项')
  }

  console.log('\n[3] 还挂别的节点 → 只删本节点这条边')
  {
    const a = node('节点A')
    const b = node('节点B')
    const q = question('同时挂 A 和 B 的题', [a, b])
    assert(links(q).length === 2, '[3] 初始：题目挂 2 个节点')

    const r = knowledge.remove(a)
    assert(r.ok === true, '[3] 删除 A ok')
    assert(r.question_reassign?.edge_removed.includes(q) === true, '[3] 方案：1 道只删本节点边')
    assert(r.question_reassign?.relinked.length === 0, '[3] 没有改挂（题还有别的关联）')
    assert(links(q).join(',') === b, `[3] 题目仍挂 B（现在挂 ${links(q)}）`)
    const qRow = db.prepare('SELECT relate_knowledge_ids FROM question WHERE question_id=?').get(q) as { relate_knowledge_ids: string }
    assert(JSON.parse(qRow.relate_knowledge_ids).join(',') === b, '[3] JSON 兜底字段只剩 B')
  }

  console.log('\n[4] 父节点也被软删 → 视为无可用父，题目变未关联')
  {
    const parent = node('即将被删的父')
    const child = node('子节点', parent)
    const q = question('只挂子节点的题', [child])
    // 先把父节点软删（直接走 repo，不触发题目处置）
    db.prepare('UPDATE knowledge SET deleted_at=? WHERE knowledge_id=?').run(new Date().toISOString(), parent)
    const r = knowledge.remove(child)
    assert(r.ok === true, '[4] 删除 ok')
    assert(r.question_reassign?.unlinked.includes(q) === true, '[4] 父已删 → 题目变未关联')
    assert(links(q).length === 0, '[4] 题目已无关联')
  }

  console.log('\n[5] 混合场景：有父节点 → 两道单挂题改挂父、一道多挂题只删边')
  {
    const parent = node('混合父')
    const target = node('混合待删', parent)
    const other = node('别的节点')
    const qRelink1 = question('单挂题1', [target])
    const qRelink2 = question('单挂题2', [target])
    const qEdge = question('多挂题', [target, other])

    const r = knowledge.remove(target)
    assert(r.ok === true, '[5] 删除 ok')
    assert(r.question_reassign?.total === 3, `[5] 共 3 道（${r.question_reassign?.total}）`)
    // 改挂/未关联的判据是「被删节点有没有可用父」，是节点级的，不是题目级的：
    // target 有父 → 两道单挂题都改挂父节点；只有多挂题走 edge_removed。
    assert(r.question_reassign?.relinked.length === 2, `[5] 2 道改挂（${r.question_reassign?.relinked.length}）`)
    assert(r.question_reassign?.unlinked.length === 0, '[5] 0 道未关联')
    assert(r.question_reassign?.edge_removed.length === 1, '[5] 1 道只删边')
    assert(links(qRelink1).join(',') === parent, '[5] 单挂题1 现挂父节点')
    assert(links(qRelink2).join(',') === parent, '[5] 单挂题2 现挂父节点')
    assert(links(qEdge).join(',') === other, '[5] 多挂题只剩别的节点')
  }

  console.log('\n[6] 不存在的节点')
  {
    const ghost = knowledge.remove('kn_does_not_exist_xyz')
    assert(ghost.ok === false, '[6] 不存在的节点 ok=false')
    assert(ghost.question_reassign === undefined, '[6] 无处置方案')
  }

  console.log('\n[7] 无挂题节点：删除照常，方案为空')
  {
    const empty = node('空节点')
    const r = knowledge.remove(empty)
    assert(r.ok === true, '[7] 空节点删除 ok')
    assert(r.question_reassign?.total === 0, '[7] 方案 total=0')
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  if (fail > 0) process.exitCode = 1
  closeDatabase()
}

void main()
