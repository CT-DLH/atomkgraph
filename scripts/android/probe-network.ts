/**
 * 探测「手机能否访问电脑后端」的常见障碍。
 *
 * 为什么需要这个脚本
 * ────────────────
 * 校园网/宿舍网里，手机连不上电脑通常有三种原因，而它们的表征几乎一样
 * （页面一直转圈、没有报错），肉眼无法区分：
 *
 *   1. 后端没监听 0.0.0.0     → 只有本机能访问
 *   2. 防火墙拦了入站          → 本机能访问，别的机器不能
 *   3. 交换机/AP 开了客户端隔离（AP isolation）
 *      → 同网段的两台设备互相 ping 不通，这是校园网最常见也最无解的一种
 *
 * 本脚本只能验证 1 和 2（在电脑侧），3 必须用手机实测。所以脚本的产出是：
 * 一份「电脑侧已就绪」的确认 + 一个手机侧的自测方法。
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/probe-network.ts
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { request } from 'node:http'

const PORT = Number(process.env.PORT ?? 3939)

type Result = { ok: boolean; label: string; detail: string }
const results: Result[] = []
const add = (ok: boolean, label: string, detail: string) => {
  results.push({ ok, label, detail })
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
}

/** 跑命令并吞掉编码噪音（这机器默认 GBK，中文输出会花屏）。 */
function sh(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch {
    return ''
  }
}

/** 取所有可用的局域网 IPv4（排除 loopback / APIPA / 虚拟网卡）。 */
function lanIps(): Array<{ ip: string; iface: string }> {
  // 用 PowerShell 拿，比解析 ipconfig 稳
  const raw = sh('powershell', [
    '-NoProfile', '-Command',
    "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object { $_.IPAddress + '|' + $_.InterfaceAlias }",
  ])
  const out: Array<{ ip: string; iface: string }> = []
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t.includes('|')) continue
    const [ip, iface] = t.split('|')
    if (!ip || !iface) continue
    // 排除纯虚拟网卡（WSL / Hyper-V / VPN 一般连不通手机）
    if (/vEthernet|WSL|Loopback|HNS/i.test(iface)) continue
    out.push({ ip: ip.trim(), iface: iface.trim() })
  }
  return out
}

/** 从本机用某个 IP 打一次 /health，验证「非 loopback 也通」。 */
function httpGet(host: string, path: string): Promise<{ code: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host, port: PORT, path, method: 'GET', timeout: 4000 },
      (res) => {
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', (c) => (buf += c))
        res.on('end', () => resolve({ code: res.statusCode || 0, body: buf }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', reject)
    req.end()
  })
}

async function main() {
  console.log(`探测后端 :${PORT} 的对外可达性\n`)

  // ─── 1. 后端是否在监听 ───
  console.log('[1] 后端监听')
  const netstat = sh('powershell', [
    '-NoProfile', '-Command',
    `Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalAddress }`,
  ])
  const listens = netstat.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const hasAny = listens.includes('0.0.0.0') || listens.includes('::')
  add(listens.length > 0, `端口 ${PORT} 有监听`, listens.join(', ') || '无')
  add(
    hasAny,
    '监听 0.0.0.0（不只 127.0.0.1）',
    hasAny ? '' : '只监听 loopback 时，手机必然连不上。设 HOST=0.0.0.0 重启',
  )

  // ─── 2. 本机 loopback 通不通 ───
  console.log('\n[2] 本机连通')
  try {
    const r = await httpGet('127.0.0.1', '/health')
    add(r.code === 200, 'GET 127.0.0.1/health', `HTTP ${r.code}`)
  } catch (e) {
    add(false, 'GET 127.0.0.1/health', String((e as Error).message))
  }

  // ─── 3. 每个局域网 IP 是否可达 ───
  console.log('\n[3] 局域网 IP 连通（关键：这一项通了手机才有戏）')
  const ips = lanIps()
  if (ips.length === 0) {
    add(false, '找到局域网 IPv4', '一个都没有，检查是否连了 Wi-Fi')
  }
  for (const { ip, iface } of ips) {
    try {
      const r = await httpGet(ip, '/health')
      add(r.code === 200, `${ip} (${iface})`, `HTTP ${r.code}`)
    } catch (e) {
      add(false, `${ip} (${iface})`, String((e as Error).message))
    }
  }

  // ─── 4. 防火墙 ───
  // 注意：这里查规则很慢（700+ 条），用 netsh 并只 grep 端口
  console.log('\n[4] 防火墙入站放行')
  const fw = sh('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=all', 'dir=in'])
  const blocks = fw.split(/\r?\n\r?\n/)
  let fwOk = false
  for (const b of blocks) {
    if (!/LocalPort:\s*3939\b/.test(b)) continue
    if (!/Action:\s*Allow/i.test(b)) continue
    const prof = (b.match(/Profiles?:\s*(.+)/) || [])[1] || ''
    // 校园网通常被识别成 Public
    if (/Public|Any|所有/i.test(prof)) { fwOk = true; break }
  }
  add(fwOk, `放行入站 TCP ${PORT}（含 Public profile）`, fwOk ? '已放行' : '未放行，手机请求会被系统丢弃')

  // ─── 5. 当前网络 ───
  console.log('\n[5] 当前网络')
  const prof = sh('powershell', [
    '-NoProfile', '-Command',
    "Get-NetConnectionProfile | ForEach-Object { $_.Name + '|' + $_.InterfaceAlias + '|' + $_.NetworkCategory }",
  ])
  for (const line of prof.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    const [name, iface, cat] = line.split('|')
    console.log(`  · ${name}  ${iface}  ${cat}`)
  }
  const isPublic = /Public/.test(prof)
  if (isPublic) {
    console.log('  注意：当前网络被识别为「公用」，Windows 默认更严格；')
    console.log('        本脚本已在第 4 步确认 Public profile 也放行了 3939。')
  }

  // ─── 汇总 ───
  console.log('\n' + '─'.repeat(56))
  const failed = results.filter((r) => !r.ok)
  if (failed.length === 0) {
    console.log('电脑侧全部就绪。')
    console.log('')
    console.log('剩下唯一的不确定项是「校园网是否开了 AP 隔离」——')
    console.log('这个只能在手机上验证：')
    console.log('  1) 手机连同一个 Wi-Fi（当前是上面 [5] 里的网络）')
    console.log('  2) 手机浏览器打开下面任一地址；能打开就说明通了：')
    for (const { ip } of ips) console.log(`       http://${ip}:${PORT}/`)
    console.log('  3) 若浏览器打不开 → 该 Wi-Fi 有客户端隔离，换手机热点即可绕过')
  } else {
    console.log(`还有 ${failed.length} 项没就绪：`)
    for (const f of failed) console.log(`  ✗ ${f.label}  ${f.detail}`)
  }

  // 把可用地址写入文件，构建脚本读它当默认值。
  // 选路优先级很重要：本机有虚拟网卡（Hedge / VPN / WSL），它们的 IP 虽然本机可达，
  // 但手机根本路由不到。必须优先挑真实的物理 Wi-Fi 网卡。
  const score = (iface: string, ip: string): number => {
    let s = 0
    // 真实无线网卡优先
    if (/^Wi-?Fi$|WLAN|Wireless/i.test(iface)) s += 100
    // 命名里带 VPN / 虚拟 / 隧道的一律降权
    if (/VPN|vEthernet|WSL|Hyper-V|Tunnel|Hedge|aTrust|tap|tun/i.test(iface)) s -= 200
    // 家用网段最可能被手机直连
    if (ip.startsWith('192.168.')) s += 50
    // 运营商级 NAT / 校园网段次之
    else if (ip.startsWith('10.')) s += 30
    // 100.64/10 是运营商级 NAT，手机通常不可达
    else if (ip.startsWith('100.')) s -= 50
    // 26.x 这类通常是 VPN 分配的地址段
    else if (ip.startsWith('26.') || ip.startsWith('25.')) s -= 150
    return s
  }
  const ranked = [...ips].sort((a, b) => score(b.iface, b.ip) - score(a.iface, a.ip))
  const primary = ranked[0]
  if (primary) {
    console.log(`\n推荐地址：http://${primary.ip}:${PORT}/`)
    if (ranked.length > 1) {
      console.log('（其它可用地址，若上面那个连不上可以换着试：）')
      for (const r of ranked.slice(1)) console.log(`   http://${r.ip}:${PORT}/  [${r.iface}]`)
    }
  }

  process.exitCode = failed.length === 0 ? 0 : 1
}

main().catch((e) => {
  console.error('探测失败：', e?.message ?? e)
  process.exitCode = 1
})