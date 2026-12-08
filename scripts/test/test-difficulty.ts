// 难度系数（R22）测试：纯函数 + **数据迁移**。
// 运行：npx tsx scripts/test-difficulty.ts
//
// 为什么要专门测迁移：这是**改库操作**——把存量数据的 1-5 等级改写成 0-1 比例。
// 一旦写错（比如条件写成 `>= 1`，或没有幂等保护），用户全部知识点的难度会被
// 反复换算、越改越离谱，而且**没有任何报错**。所以这里既测映射关系，也测幂等。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { SCHEMA_VERSION } from '../../packages/core/src/db/schema.js'
import {
  DEFAULT_DIFFICULTY,
  clampDifficulty,
  difficultyWeight,
} from '../../packages/core/src/index.js'
import { KnowledgeRepository } from '../../packages/core/src/repositories/knowledge-repo.js'
import { QuestionRepository } from '../../packages/core/src/repositories/question-repo.js'
import type { DB } from '../../packages/core/src/db/connection.js'

let ok = 0
let bad = 0
function check(cond: unknown, msg: string, extra = ''): void {
  if (cond) {
    ok++
    console.log(`✅ ${msg}${extra ? `  -> ${extra}` : ''}`)
  } else {
    bad++
    console.log(`❌ ${msg}${extra ? `  -> ${extra}` : ''}`)
  }
}

// ───────────────────────────────────────────────────────────────────────────
// A. clampDifficulty：收敛而非抛错
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[A] clampDifficulty 归一化')
check(clampDifficulty(0.35) === 0.35, '[A1] 区间内原样通过')
check(clampDifficulty(1) === 1 && clampDifficulty(0) === 0, '[A2] 端点合法（1=必会，0=完全不会）')
check(clampDifficulty(1.7) === 1, '[A3] 上越界收敛到 1', `${clampDifficulty(1.7)}`)
check(clampDifficulty(-3) === 0, '[A4] 下越界收敛到 0', `${clampDifficulty(-3)}`)
check(clampDifficulty(5) === 1, '[A5] 老刻度值 5 被收敛（不抛错）', `${clampDifficulty(5)}`)
check(clampDifficulty('0.7') === 0.7, '[A6] 数字字符串可解析', `${clampDifficulty('0.7')}`)
check(clampDifficulty('abc') === DEFAULT_DIFFICULTY, '[A7] 非数字 → 默认难度', `${clampDifficulty('abc')}`)
check(clampDifficulty(NaN) === DEFAULT_DIFFICULTY, '[A8] NaN → 默认难度')
check(clampDifficulty(undefined) === DEFAULT_DIFFICULTY, '[A9] undefined → 默认难度')
check(clampDifficulty(0.30000000000000004) === 0.3, '[A10] 消掉浮点噪声')

// ───────────────────────────────────────────────────────────────────────────
// B. difficultyWeight：难者权重高（这是掌握度加权的方向性问题）
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[B] difficultyWeight 方向性')
check(difficultyWeight(1) === 1, '[B1] 送分题（1.0）权重最低 =1', `${difficultyWeight(1)}`)
check(difficultyWeight(0) === 5, '[B2] 完全不会（0）权重最高 =5', `${difficultyWeight(0)}`)
check(difficultyWeight(0.2) === 4.2, '[B3] 难题（0.2）权重 4.2', `${difficultyWeight(0.2)}`)
check(difficultyWeight(0.1) > difficultyWeight(0.9), '[B4] **越小越难 → 权重越大**（方向不能反）')
check(difficultyWeight(3) === 1, '[B5] 越界值被收敛后不炸（等价 1.0）')

// ───────────────────────────────────────────────────────────────────────────
// C. 迁移：1-5 → 0-1（真实文件库 + 重开触发迁移）
// ───────────────────────────────────────────────────────────────────────────
console.log('\n[C] 数据迁移 1-5 → 0-1')

const dir = mkdtempSync(join(tmpdir(), 'akg-diff-'))
const file = join(dir, 'mig.db')

/** 打开库、把指定行改成「老刻度」值、关闭（模拟迁移前的历史数据）。 */
function seedLegacy(oldLevels: number[]): void {
  const db: DB = openDatabase(file)
  const krepo = new KnowledgeRepository(db)
  const qrepo = new QuestionRepository(db)
  oldLevels.forEach((lv, i) => {
    const k = krepo.create({ title: `K${i}` })
    // 直接写库绕过 clamp：这才是「迁移前存量数据」的真实形态
    db.prepare('UPDATE knowledge SET difficulty = ? WHERE knowledge_id = ?').run(lv, k.knowledge_id)
    const q = qrepo.create({ content: `Q${i}` })
    db.prepare('UPDATE question SET difficulty = ? WHERE question_id = ?').run(lv, q.question_id)
  })
  db.close()
}

/** 迁移后读出两侧难度（按标题排序——create_time 同毫秒，不能用来定序）。 */
function readBack(): { k: number[]; q: number[] } {
  const db: DB = openDatabase(file)
  const k = (db.prepare('SELECT difficulty FROM knowledge ORDER BY title').all() as Array<{ difficulty: number }>).map((r) => r.difficulty)
  const q = (db.prepare('SELECT difficulty FROM question ORDER BY content').all() as Array<{ difficulty: number }>).map((r) => r.difficulty)
  db.close()
  return { k, q }
}

try {
  seedLegacy([1, 2, 3, 4, 5])
  const first = readBack()
  const expect = [1, 0.8, 0.6, 0.4, 0.2]
  check(
    JSON.stringify(first.k) === JSON.stringify(expect),
    '[C1] knowledge：老 1-5 → 1/0.8/0.6/0.4/0.2（序关系保持：老难题仍更难）',
    first.k.join(','),
  )
  check(
    JSON.stringify(first.q) === JSON.stringify(expect),
    '[C2] question：同一映射也应用在题目侧',
    first.q.join(','),
  )

  // 幂等：**再开几次都不许变**（靠取值域 >1 判定，不靠 schema_version）
  const second = readBack()
  const third = readBack()
  check(
    JSON.stringify(second) === JSON.stringify(first) && JSON.stringify(third) === JSON.stringify(first),
    '[C3] 幂等：重复打开数据库不再二次换算',
    `2nd=${second.k.join(',')} 3rd=${third.k.join(',')}`,
  )

  // 脏值：> 5 的一律归 0.2（历史手工改库/异常写入的兜底）
  {
    const db: DB = openDatabase(file)
    const krepo = new KnowledgeRepository(db)
    const k = krepo.create({ title: 'zzz-dirty' })
    db.prepare('UPDATE knowledge SET difficulty = 99 WHERE knowledge_id = ?').run(k.knowledge_id)
    db.close()
  }
  const dirty = openDatabase(file)
  const dv = (dirty.prepare("SELECT difficulty FROM knowledge WHERE title = 'zzz-dirty'").get() as { difficulty: number }).difficulty
  dirty.close()
  check(dv === 0.2, '[C4] 脏值（>5）收敛到 0.2', `${dv}`)

  // 迁移后表里不应再有越界值
  const after = openDatabase(file)
  const oob = (after.prepare('SELECT COUNT(*) AS n FROM knowledge WHERE difficulty > 1 OR difficulty < 0').get() as { n: number }).n
  const oobQ = (after.prepare('SELECT COUNT(*) AS n FROM question WHERE difficulty > 1 OR difficulty < 0').get() as { n: number }).n
  const ver = (after.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value
  after.close()
  check(oob === 0 && oobQ === 0, '[C5] 迁移后无越界难度值（knowledge + question）', `k=${oob} q=${oobQ}`)
  check(ver === String(SCHEMA_VERSION), `[C6] schema_version = ${SCHEMA_VERSION}`, ver)

  // 新建节点的默认值是合法的 0-1 值，不会被迁移误伤
  const fresh = openDatabase(file)
  const fk = new KnowledgeRepository(fresh).create({ title: 'fresh' })
  fresh.close()
  check(fk.difficulty === DEFAULT_DIFFICULTY, '[C7] 未指定难度 → 默认 0.6', `${fk.difficulty}`)
} finally {
  // Windows 上 sqlite 句柄释放有延迟，删不掉就留给系统清 temp——不影响测试结论
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(`\n总计 ${ok}/${ok + bad} 通过`)
if (bad > 0) process.exit(1)
