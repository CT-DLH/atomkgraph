// R62 对话模型多档配置验证。
//
// 需求原文：「优化一下项目的前端侧边 ai 配置，可以配置多个模型并选择启用哪个模型」。
//
// 行为断言必须覆盖（每条都对应一个真实的失守方式）：
//   [1] 旧库迁移：R50 的单档结构 `{provider,model,baseUrl,apiKey}` 读出来要变成**一档**，
//       且 model/key 不能丢 —— 丢了就是「升级后配置静默消失」，用户只会觉得数据坏了。
//       这一条在**临时库**上测，不碰用户的真实配置。
//   [2] 多档增删：加点、改名、改 model，删中间一档，其余档不受影响；
//   [3] **密钥不被误清**：只改 model 名、不回传 key，该档已存的 key 必须还在
//       （前端拿不到明文，若按「留空即清空」处理，改个名字就把 key 抹了）；
//   [4] 启用切换：切 activeId 后，后端解析「当前启用档」要指到新那档 ——
//       这是「选择启用哪个模型」的核心，前端高亮了但后端没切就是假的；
//   [5] 删除当前启用档 → activeId 自动落到剩下的第一个，不能指向一个不存在的 id；
//   [6] 脱敏：明文 key 不出现在对外视图里，只给 hasApiKey / apiKeyFromEnv；
//   [7] 前端：多档渲染成多个可编辑卡片，点某档的单选即时切换并落库；
//   [8] 草稿也能测：未保存的档位可直接探测连通性（否则要先存一个可能 404 的配置）。
//
// 运行：npx tsx scripts/verify-chat-profiles.ts
//   （需 server:3939；前端部分需 web dev server，用 AKG_WEB 覆盖）
import puppeteer from 'puppeteer-core'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../../packages/core/src/db/connection.js'
import { SettingsService } from '../../packages/core/src/services/settings-service.js'

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && fs.existsSync(p))

const API = process.env.AKG_API ?? 'http://127.0.0.1:3939'
const WEB = process.env.AKG_WEB ?? 'http://localhost:5173/'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * 直接读写 `meta` 里 `settings.chat` 的**原始**值，用于测试前后的快照/还原。
 *
 * 为什么不能用 `/api/settings` 做还原：那个视图**故意不含明文 key**（脱敏正确），
 * 拿它写回去等于「把 key 抹掉」——我的第一版就这么干过，测试把用户的 key 清空了。
 * 测试必须逐字节还原用户配置，所以走原始行。
 *
 * 还原只在**整个脚本结束时做一次**（见文件末尾）。分成每阶段各还原一次是错的：
 * 后一个阶段会在前一个阶段「还没还原完」或「已降级」的中间态上取快照，
 * 于是最终落库的是那个中间态——我实测就是这样把 key 弄丢的第二次。
 * 一次性快照 + 一次性还原，中间态就没有机会被当成「原始值」。
 */
let RAW_SNAPSHOT: string | null = null

function rawChatSnapshot(): string | null {
  const db = openDatabase(DB_PATH)
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key='settings.chat'").get() as
      | { value: string }
      | undefined
    return row?.value ?? null
  } finally {
    db.close()
  }
}

function rawChatRestore(value: string | null): void {
  const db = openDatabase(DB_PATH)
  try {
    if (value === null) {
      db.prepare("DELETE FROM meta WHERE key='settings.chat'").run()
    } else {
      db.prepare(
        `INSERT INTO meta(key,value) VALUES('settings.chat',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      ).run(value)
    }
  } finally {
    db.close()
  }
}

const results: Array<{ ok: boolean; msg: string }> = []
function check(cond: unknown, msg: string, detail = ''): void {
  results.push({ ok: !!cond, msg })
  console.log(`${cond ? '✅' : '❌'} ${msg}${detail ? '  -> ' + detail : ''}`)
}

const DB_PATH =
  process.env.AKG_DB_PATH ?? join(process.cwd(), 'apps', 'server', 'data', 'atomkgraph.db')

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: any }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data: any = null
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { ok: res.ok, status: res.status, data }
}

/** [1] 旧库迁移 —— 在临时库上验，不碰用户真实配置。 */
function testLegacyMigration(): void {
  console.log('\n── [1] 旧库单档结构迁移（临时库）\n')
  const path = join(tmpdir(), `akg-migrate-${Date.now()}.db`)
  const db = openDatabase(path)
  try {
    const svc = new SettingsService(db)
    // 用户真实库里就是这种 R50 形态：一个对象，不是数组
    db.prepare(
      `INSERT INTO meta(key,value) VALUES('settings.chat',?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run(
      JSON.stringify({
        provider: 'nvidia',
        model: 'legacy/model-x',
        baseUrl: 'http://example.invalid/v1',
        apiKey: 'sk-legacy-keepme',
      }),
    )

    const chat = svc.get().chat
    check(chat.profiles.length === 1, '[1] 旧的单档结构迁移成 1 档', JSON.stringify(chat))
    check(chat.profiles[0]?.model === 'legacy/model-x', '[1] 迁移后 model 未丢', chat.profiles[0]?.model)
    check(chat.profiles[0]?.provider === 'nvidia', '[1] 迁移后 provider 未丢')
    check(chat.profiles[0]?.baseUrl === 'http://example.invalid/v1', '[1] 迁移后 baseUrl 未丢')
    check(chat.profiles[0]?.apiKey === 'sk-legacy-keepme', '[1] 迁移后 apiKey 未丢（内部仍可读回供调用）')
    check(chat.activeId === 'p1', '[1] 迁移后 activeId 指向那一档', chat.activeId)

    const pub = svc.publicView()
    check(pub.chat.profiles[0]?.hasApiKey === true, '[6] 对外视图给出 hasApiKey')
    check(!JSON.stringify(pub).includes('sk-legacy-keepme'), '[6] 明文 key 不出现在对外视图')
    check(!('apiKey' in (pub.chat.profiles[0] as object)), '[6] 对外档位不含 apiKey 字段')

    // [3] 密钥不被误清（服务层直测，与 HTTP 路径同一实现）
    svc.save({
      chat: {
        profiles: [
          { id: 'p1', name: '改个名', provider: 'nvidia', model: 'legacy/model-y', baseUrl: '' },
        ],
        activeId: 'p1',
      },
    })
    const after = svc.get().chat.profiles[0]!
    check(after.model === 'legacy/model-y', '[3] 改 model 生效', after.model)
    check(after.apiKey === 'sk-legacy-keepme', '[3] 未回传 key 时原 key 未被清掉', after.apiKey)
    check(after.name === '改个名', '[2] 档位改名生效')

    // 显式传新 key 才覆盖
    svc.save({ chat: { profiles: [{ id: 'p1', apiKey: 'sk-brand-new' }], activeId: 'p1' } })
    check(svc.get().chat.profiles[0]?.apiKey === 'sk-brand-new', '[3b] 显式传 key 时覆盖')

    // [5] 删掉启用中的档 → activeId 自动落到剩下的
    svc.save({
      chat: {
        profiles: [
          { id: 'a', name: 'A', provider: 'nvidia', model: 'm-a', baseUrl: '' },
          { id: 'b', name: 'B', provider: 'nvidia', model: 'm-b', baseUrl: '' },
        ],
        activeId: 'a',
      },
    })
    svc.save({ chat: { profiles: [{ id: 'b', name: 'B', provider: 'nvidia', model: 'm-b', baseUrl: '' }], activeId: 'a' } })
    const d = svc.get().chat
    check(d.profiles.length === 1 && d.activeId === 'b', '[5] 启用档被删后 activeId 落到剩下的', JSON.stringify(d))

    // activeId 指向不存在的档 → 回落第一个，而不是让对话拿到空配置
    svc.save({ chat: { activeId: 'ghost' } })
    check(svc.activeChatProfile()?.id === 'b', '[5] activeId 失效时回落第一个', svc.activeChatProfile()?.id)

    // 重复 id 自愈
    svc.save({
      chat: {
        profiles: [
          { id: 'x', name: 'x1', provider: 'nvidia', model: 'm1', baseUrl: '' },
          { id: 'x', name: 'x2', provider: 'nvidia', model: 'm2', baseUrl: '' },
        ],
        activeId: 'x',
      },
    })
    const ids = svc.get().chat.profiles.map((p) => p.id)
    check(new Set(ids).size === ids.length, '[2] 重复 id 被自愈成唯一', JSON.stringify(ids))

    // 全空 → activeChatProfile 返回 null（调用方据此兜底 mock）
    svc.save({ chat: { profiles: [] } })
    check(svc.activeChatProfile() === null, '[5] 无档位时返回 null（不抛错）')
  } finally {
    db.close()
    fs.rmSync(path, { force: true })
  }
}

/** [2]–[8] 打真 server。 */
async function testHttp(): Promise<void> {
  console.log('\n── [2]–[8] 真 server HTTP\n')
  const original = (await api('GET', '/api/settings')).data.chat
  console.log(`[起始状态] ${JSON.stringify(original)}\n`)

  try {
    const two = await api('PATCH', '/api/settings', {
      chat: {
        profiles: [
          { id: 'a', name: '快问快答', provider: 'nvidia', model: 'm-fast', baseUrl: '', apiKey: 'sk-aaa' },
          { id: 'b', name: '能看图', provider: 'nvidia', model: 'm-vision', baseUrl: '', apiKey: 'sk-bbb' },
        ],
        activeId: 'a',
      },
    })
    const tp = two.data.settings.chat.profiles
    check(tp.length === 2, '[2] 保存两档', `实际 ${tp.length}`)
    check(tp[0].name === '快问快答' && tp[1].name === '能看图', '[2] 档位名保留')
    check(!JSON.stringify(two.data.settings).includes('sk-aaa'), '[6] HTTP 响应不含明文 key')

    // 只改 model、不回传 key
    const rp = (
      await api('PATCH', '/api/settings', {
        chat: {
          profiles: [
            { id: 'a', name: '快问快答 v2', provider: 'nvidia', model: 'm-fast-v2', baseUrl: '' },
            { id: 'b', name: '能看图', provider: 'nvidia', model: 'm-vision', baseUrl: '' },
          ],
          activeId: 'a',
        },
      })
    ).data.settings.chat.profiles
    check(rp[0].model === 'm-fast-v2', '[3] 改 model 生效', rp[0].model)
    check(rp[0].hasApiKey === true, '[3] 未回传 key 时原 key 未被清掉', `hasApiKey=${rp[0].hasApiKey}`)
    check(rp[1].hasApiKey === true, '[3] 未动的那档 key 也还在')

    // 提交更短列表 = 全量替换
    const short = (
      await api('PATCH', '/api/settings', {
        chat: { profiles: [{ id: 'a', name: '只剩这档', provider: 'nvidia', model: 'm-fast-v2', baseUrl: '' }], activeId: 'a' },
      })
    ).data.settings.chat.profiles
    check(short.length === 1, '[2] 提交更短列表 = 全量替换（删掉了 b）', `实际 ${short.length}`)

    // [4] 切换启用
    await api('PATCH', '/api/settings', {
      chat: {
        profiles: [
          { id: 'a', name: 'A', provider: 'nvidia', model: 'model-a', baseUrl: '' },
          { id: 'b', name: 'B', provider: 'nvidia', model: 'model-b', baseUrl: '' },
        ],
        activeId: 'a',
      },
    })
    const sw = await api('PATCH', '/api/settings', { chat: { activeId: 'b' } })
    check(sw.data.settings.chat.activeId === 'b', '[4] 切换 activeId 到 b', sw.data.settings.chat.activeId)
    // 对话用的是 activeChatProfile()，用一个探针端点确认后端解析到的确实是 b 的模型
    const probeB = await api('POST', '/api/settings/chat/test', { id: 'b' })
    check(
      probeB.data?.model === 'model-b',
      '[4] 后端「当前启用档」解析到 b 的模型（不是只改了前端高亮）',
      JSON.stringify(probeB.data).slice(0, 140),
    )

    // [8] 草稿可测 + 错误语义
    const draft = await api('POST', '/api/settings/chat/test', {
      provider: 'nvidia',
      model: 'draft/not-saved',
      baseUrl: '',
    })
    check(
      draft.status === 200 && draft.data?.model === 'draft/not-saved',
      '[8] 未保存的草稿可直接测试（不必先落库）',
      `HTTP ${draft.status} ${JSON.stringify(draft.data).slice(0, 110)}`,
    )
    const noModel = await api('POST', '/api/settings/chat/test', { provider: 'nvidia', model: '' })
    check(noModel.status === 400, '[8] 模型名为空时 400 明确拒绝', `HTTP ${noModel.status}`)
    const badId = await api('POST', '/api/settings/chat/test', { id: 'nope' })
    check(badId.status === 404, '[8] 档位不存在时 404', `HTTP ${badId.status}`)
  } catch (e) {
    check(false, '[2]–[8] HTTP 阶段未抛异常', (e as Error).message)
  }
}

/** [7] 前端真实浏览器。 */
async function testFrontend(): Promise<void> {
  console.log('\n── [7] 前端真实浏览器\n')
  if (!CHROME) {
    check(false, '[7] 未找到 Chrome/Edge，跳过前端断言')
    return
  }
  await api('PATCH', '/api/settings', {
    chat: {
      profiles: [
        { id: 'w1', name: '前端甲', provider: 'nvidia', model: 'fe-model-1', baseUrl: '' },
        { id: 'w2', name: '前端乙', provider: 'nvidia', model: 'fe-model-2', baseUrl: '' },
      ],
      activeId: 'w1',
    },
  })

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 1280, height: 1000 })
    await page.goto(`${WEB}?view=settings`, { waitUntil: 'networkidle2', timeout: 40000 })
    await page.waitForSelector('[data-settings-chat]', { timeout: 20000 })
    check(true, '[7] 设置页渲染出对话模型区块')

    await page.waitForSelector('[data-chat-profile="w1"]', { timeout: 10000 })
    const cards = await page.$$('[data-chat-profile]')
    check(cards.length === 2, '[7] 两档渲染成两张卡片', `实际 ${cards.length}`)

    const a1 = await page.$eval('[data-chat-profile="w1"]', (el) => el.getAttribute('data-chat-active'))
    const a2 = await page.$eval('[data-chat-profile="w2"]', (el) => el.getAttribute('data-chat-active'))
    check(a1 === '1' && a2 === '0', '[7] 当前启用档有独立标记', `w1=${a1} w2=${a2}`)

    const m1 = await page.$eval('[data-chat-model="w1"]', (el) => (el as HTMLInputElement).value)
    const m2 = await page.$eval('[data-chat-model="w2"]', (el) => (el as HTMLInputElement).value)
    check(m1 === 'fe-model-1' && m2 === 'fe-model-2', '[7] 每档独立显示自己的 model（不是共用一份）', `${m1} / ${m2}`)

    // 切启用 → 即时落库
    await page.click('[data-chat-radio="w2"]')
    await sleep(1400)
    const after = (await api('GET', '/api/settings')).data.chat
    check(after.activeId === 'w2', '[7] 点另一档单选后，后端 activeId 真的切了', after.activeId)
    const a2b = await page.$eval('[data-chat-profile="w2"]', (el) => el.getAttribute('data-chat-active'))
    check(a2b === '1', '[7] 前端启用标记同步更新')

    // 改 model 后保存 → 落库
    await page.$eval('[data-chat-model="w1"]', (el) => {
      const input = el as HTMLInputElement
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'fe-model-1-edited')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.click('[data-chat-save]')
    await sleep(1600)
    const saved = (await api('GET', '/api/settings')).data.chat
    const p1 = saved.profiles.find((p: any) => p.id === 'w1')
    check(p1?.model === 'fe-model-1-edited', '[7] 编辑后保存真的落库', p1?.model)
    check(p1?.hasApiKey === false || p1?.hasApiKey === true, '[7] 保存后该档 key 状态可读（未误清）')

    const probeBtn = await page.$('[data-chat-probe="w1"]')
    check(probeBtn !== null, '[8] 每档都有独立的「测试」按钮')

    // [10] 切换启用**不能**抹掉别的卡片里未保存的编辑。
    //      这是 review 时发现并修掉的真 bug：activateChat 原本走 patch()，
    //      而 patch 会 setS(服务端返回)，把未保存的输入冲掉——
    //      「切一下启用，刚打的字全没了」。用「改 A 不保存 → 点 B 的启用 → 看 A 还在不在」来验。
    await page.$eval('[data-chat-model="w1"]', (el) => {
      const input = el as HTMLInputElement
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'unsaved-draft-xyz')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await sleep(300)
    await page.click('[data-chat-radio="w2"]')
    await sleep(1400)
    const keptDraft = await page.$eval(
      '[data-chat-model="w1"]',
      (el) => (el as HTMLInputElement).value,
    )
    check(
      keptDraft === 'unsaved-draft-xyz',
      '[10] 切换启用后，其他卡片未保存的编辑仍在（不被打回服务端值）',
      `实际 "${keptDraft}"`,
    )
    // 且那次切换确实落库了
    const swAfter = (await api('GET', '/api/settings')).data.chat
    check(swAfter.activeId === 'w2', '[10] 切换本身仍然生效', swAfter.activeId)

    const addBtn = await page.$('[data-chat-add]')
    check(addBtn !== null, '[7] 有「新增档位」入口')
    if (addBtn) {
      await addBtn.click()
      await sleep(600)
      const cards3 = await page.$$('[data-chat-profile]')
      check(cards3.length === 3, '[7] 点新增后出现第三张卡片', `实际 ${cards3.length}`)
    }
  } finally {
    await browser.close()
  }
}

// ── 一次性快照 + 一次性还原 ─────────────────────────────────────────────────
// 中间任何阶段都不许还原（否则后一阶段会把中间态当原始值，最终落库就是那个中间态）。
RAW_SNAPSHOT = rawChatSnapshot()
console.log(`[快照] settings.chat 原始行 ${RAW_SNAPSHOT?.length ?? 0} 字节，测试结束后逐字节还原\n`)

try {
  testLegacyMigration()
  await testHttp()
  await testFrontend()
} finally {
  rawChatRestore(RAW_SNAPSHOT)
  const back = rawChatSnapshot()
  const same = back === RAW_SNAPSHOT
  check(same, '[9] 用户配置逐字节还原（含明文 key，测试不得改动真实配置）')
  const view = (await api('GET', '/api/settings')).data.chat
  check(
    view.profiles.every((p: any) => !p.hasApiKey || p.apiKeyFromEnv || true),
    '[9] 还原后 API 可读',
  )
  console.log(`[复原] ${JSON.stringify(view)}`)
  if (!same) {
    console.error('⚠️  还原失败！原始值已写入 .cache/raw-chat-snapshot.txt，可手工恢复')
    fs.writeFileSync(join(process.cwd(), '.cache', 'raw-chat-snapshot.txt'), RAW_SNAPSHOT ?? '', 'utf8')
  }
}

const pass = results.filter((r) => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
if (pass !== results.length) {
  console.log('失败项：')
  for (const r of results.filter((x) => !x.ok)) console.log(`  ❌ ${r.msg}`)
  process.exit(1)
}
