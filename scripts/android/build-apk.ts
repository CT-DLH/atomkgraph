/**
 * 构建 APK（不依赖 Gradle）。
 *
 * 为什么不用 Gradle
 * ────────────────
 * Gradle 需要联网拉 AGP + 一堆依赖（首次几百 MB），而本机已装好 Android SDK 的
 * build-tools 与 platform，直接用 aapt2 / d8 / apksigner 三步就能产出可安装的 APK。
 * 这个 APK 只是 WebView 套壳，没有第三方依赖，手写构建链更可控、可复现。
 *
 * 流程
 * ────
 *   1. aapt2 compile   res/ → 各资源 .flat
 *   2. aapt2 link      .flat + AndroidManifest.xml + android.jar → 未签名 APK + R.java
 *   3. javac           .java → .class（classpath = android.jar）
 *   4. d8              .class → classes.dex
 *   5. 把 classes.dex 塞进 APK（zip）
 *   6. zipalign        对齐
 *   7. apksigner       用调试 keystore 签名（首次自动生成）
 *
 * 跑法：node node_modules/tsx/dist/cli.mjs scripts/android/build-apk.ts
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const APP = join(ROOT, 'apps', 'android')
const BUILD = join(APP, 'build')
const OUT = join(ROOT, '.cache', 'android')

// ─── 定位工具链 ───
function findSdk(): string {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk'),
    'C:\\Android\\Sdk',
    'D:\\Android\\Sdk',
  ].filter(Boolean) as string[]
  for (const c of candidates) {
    if (existsSync(join(c, 'platforms')) && existsSync(join(c, 'build-tools'))) return c
  }
  throw new Error('找不到 Android SDK（设 ANDROID_HOME 或装到默认位置）')
}

const SDK = findSdk()
const BT_VER = readdirSync(join(SDK, 'build-tools'))
  .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
  .sort((a, b) => {
    const pa = a.split('.').map(Number)
    const pb = b.split('.').map(Number)
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i]
    return 0
  })[0]
const BT = join(SDK, 'build-tools', BT_VER)

const PLATFORM = readdirSync(join(SDK, 'platforms'))
  .filter((v) => /^android-(\d+)$/.test(v))
  .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))[0]
const ANDROID_JAR = join(SDK, 'platforms', PLATFORM, 'android.jar')

const JAVA_HOME = process.env.JAVA_HOME || 'D:\\Install\\java'
const JAVAC = join(JAVA_HOME, 'bin', 'javac.exe')
const JAVA = join(JAVA_HOME, 'bin', 'java.exe')
const KEYTOOL = join(JAVA_HOME, 'bin', 'keytool.exe')

/**
 * 探测本机最适合给手机用的局域网地址，作为 APK 的默认服务器地址。
 *
 * 为什么不能简单取第一个 IP：本机有 Hedge / VPN / WSL 等虚拟网卡，
 * 它们的 IP 本机可达但手机路由不到，会把用户带进「永远转圈」的坑。
 * 因此按「物理 Wi-Fi > 家用网段 > 校园网段」加权，虚拟网卡重罚。
 */
function pickLanIp(): string | null {
  let raw = ''
  try {
    raw = execFileSync(
      'powershell',
      [
        '-NoProfile', '-Command',
        "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object { $_.IPAddress + '|' + $_.InterfaceAlias }",
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
  } catch {
    return null
  }
  const score = (iface: string, ip: string): number => {
    let s = 0
    if (/^Wi-?Fi$|WLAN|Wireless/i.test(iface)) s += 100
    if (/VPN|vEthernet|WSL|Hyper-V|Tunnel|Hedge|aTrust|tap|tun/i.test(iface)) s -= 200
    if (ip.startsWith('192.168.')) s += 50
    else if (ip.startsWith('10.')) s += 30
    else if (ip.startsWith('100.')) s -= 50
    else if (ip.startsWith('26.') || ip.startsWith('25.')) s -= 150
    return s
  }
  const cands: Array<{ ip: string; iface: string; score: number }> = []
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t.includes('|')) continue
    const [ip, iface] = t.split('|').map((x) => x.trim())
    if (!ip || !iface) continue
    cands.push({ ip, iface, score: score(iface, ip) })
  }
  cands.sort((a, b) => b.score - a.score)
  return cands.length ? cands[0].ip : null
}

console.log('工具链：')
console.log(`  SDK        ${SDK}`)
console.log(`  build-tools ${BT_VER}`)
console.log(`  platform   ${PLATFORM}`)
console.log(`  javac      ${JAVAC}`)

/** 跑一条命令，失败就带完整输出抛错（不然只能看到 exit code）。 */
function run(cmd: string, args: string[], label: string): string {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    })
    return out
  } catch (e: any) {
    const stderr = e?.stderr ? String(e.stderr) : ''
    const stdout = e?.stdout ? String(e.stdout) : ''
    throw new Error(
      `${label} 失败 (exit ${e?.status})\n` +
        `命令: ${cmd} ${args.join(' ')}\n` +
        `--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
    )
  }
}

/** 递归收集某后缀的文件。 */
function collect(dir: string, ext: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else if (name.endsWith(ext)) out.push(p)
    }
  }
  walk(dir)
  return out
}

// 找 zip 工具：优先 PowerShell 的 Compress-Archive，但它会把目录结构包一层，
// 这里改用 Java 的 jar 工具（JDK 自带，行为可控，能把文件塞进已有 zip）
const JAR = join(JAVA_HOME, 'bin', 'jar.exe')
if (!existsSync(JAR)) throw new Error(`缺 jar 工具：${JAR}`)

/**
 * 检查 apps/web/dist 是否包含窄屏适配规则。
 *
 * 只做「存在性」检查，不逐字比对：CSS 压缩后类名与格式都会变，
 * 唯一稳定的锚是三条关键规则同时出现——
 *   1. 767px 断点              （窄屏媒体查询本身）
 *   2. app-sidebar-open        （浮层打开态）
 *   3. akg-mobile-nav-btn      （拉出浮层的按钮）
 * 少任何一条都说明 dist 不是当前的构建产物，装到手机上必然布局异常。
 */
function checkWebDist(): void {
  const distDir = join(ROOT, 'apps', 'web', 'dist')
  const assetsDir = join(distDir, 'assets')
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(
      `Web 构建产物缺失：${join(distDir, 'index.html')}\n` +
        `请先执行 pnpm build:web（APK 只是壳，页面由后端托管 dist）`,
    )
  }
  if (!existsSync(assetsDir)) {
    throw new Error(`Web 构建产物缺 assets 目录：${assetsDir}`)
  }
  const cssFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.css'))
  if (cssFiles.length === 0) {
    throw new Error(`Web 构建产物里没有 CSS：${assetsDir}`)
  }
  const css = cssFiles.map((f) => readFileSync(join(assetsDir, f), 'utf8')).join('\n')
  const missing = [
    ['767px', /767px/],
    ['app-sidebar-open', /app-sidebar-open/],
    ['akg-mobile-nav-btn', /akg-mobile-nav-btn/],
  ]
    .filter(([, re]) => !(re as RegExp).test(css))
    .map(([name]) => name)
  if (missing.length) {
    throw new Error(
      `Web 构建产物不含窄屏适配规则，缺少：${missing.join('、')}\n` +
        `dist 里是旧构建。请先执行 pnpm build:web 再打包 APK。\n` +
        `（壳是纯 WebView 容器，不自带样式；dist 不懂窄屏 = 手机上布局崩）`,
    )
  }
  console.log(`dist 窄屏规则检查：通过（${cssFiles.join(', ')}）`)
}

async function main() {
  // ─── 清理 ───
  for (const d of [BUILD, OUT]) rmSync(d, { recursive: true, force: true })
  const genDir = join(BUILD, 'gen')
  const resFlat = join(BUILD, 'res-flat')
  const classes = join(BUILD, 'classes')
  const dexDir = join(BUILD, 'dex')
  for (const d of [genDir, resFlat, classes, dexDir, OUT]) mkdirSync(d, { recursive: true })

  const resDir = join(APP, 'app', 'src', 'main', 'res')
  const manifest = join(APP, 'app', 'src', 'main', 'AndroidManifest.xml')
  const javaDir = join(APP, 'app', 'src', 'main', 'java')

  // 装 APK 之前先确认 dist 带窄屏规则。
  //
  // 壳是纯 WebView 容器，自己不注入任何样式：窄屏适配（侧栏浮层 + 「☰」按钮）
  // 由 apps/web 负责。这个约定有个致命失败模式——**如果打包时 dist 是旧的**，
  // 手机上会看到桌面布局横着撑出去，而壳对此无能为力。
  // 与其在手机上表现成一个难排查的「布局怪」，不如在构建这一步就失败。
  checkWebDist()

  // ─── 1. aapt2 compile ───
  console.log('\n[1/7] aapt2 compile（资源 → .flat）')
  const resFiles = collect(resDir, '.xml')
    .concat(collect(resDir, '.png'))
    .map((p) => p)
  // aapt2 compile 支持一次传多个文件，但目录形式更简单
  run(join(BT, 'aapt2.exe'), ['compile', '--dir', resDir, '-o', resFlat], 'aapt2 compile')
  const flatCount = collect(resFlat, '.flat').length
  console.log(`  ${flatCount} 个 .flat（源 ${resFiles.length} 个资源文件）`)
  if (flatCount === 0) throw new Error('aapt2 compile 没有产出任何 .flat')

  // ─── 2. aapt2 link ───
  console.log('\n[2/7] aapt2 link（.flat + manifest → 未签名 APK + R.java）')
  const unsignedApk = join(BUILD, 'app-unsigned.apk')
  run(
    join(BT, 'aapt2.exe'),
    [
      'link',
      '-o', unsignedApk,
      '-I', ANDROID_JAR,
      '--manifest', manifest,
      '--java', genDir,
      // 让资源 id 在这些类型里稳定分配
      '--auto-add-overlay',
      ...collect(resFlat, '.flat'),
    ],
    'aapt2 link',
  )
  console.log(`  产出 ${(statSync(unsignedApk).size / 1024).toFixed(1)} KB`)

  // ─── 3. javac ───
  console.log('\n[3/7] javac（.java → .class）')
  const rJavaFiles = collect(genDir, '.java')

  // 把探测到的局域网地址作为 DEFAULT_URL 编进 APK。
  // 做法：复制一份源码到 build 目录再替换，不动仓库里的源文件——
  // 否则每次构建都会改动源码，git diff 全是噪音。
  const SRC_MAIN = join(javaDir, 'app', 'atomkgraph', 'reader', 'MainActivity.java')
  const patchedDir = join(BUILD, 'patched-src')
  mkdirSync(join(patchedDir, 'app', 'atomkgraph', 'reader'), { recursive: true })
  const PATCHED = join(patchedDir, 'app', 'atomkgraph', 'reader', 'MainActivity.java')
  const detectedIp = pickLanIp()
  let src = readFileSync(SRC_MAIN, 'utf8')
  if (detectedIp) {
    const target = `http://${detectedIp}:3939/`
    const re = /private static final String DEFAULT_URL = "[^"]*";/
    // 注意：不能拿「替换后字符串是否变化」判断是否匹配成功——
    // 若探测到的地址恰好等于源码里的默认值，替换后内容不变，会误报找不到。
    if (!re.test(src)) {
      throw new Error('注入 DEFAULT_URL 失败：源码里没匹配到该字段')
    }
    src = src.replace(re, `private static final String DEFAULT_URL = "${target}";`)
    console.log(`  默认地址注入为 ${target}（自动探测）`)
  } else {
    console.log('  ⚠ 未探测到局域网 IP，沿用源码里的默认值')
  }
  writeFileSync(PATCHED, src, 'utf8')

  run(
    JAVAC,
    [
      '-source', '8',
      '-target', '8',
      '-encoding', 'UTF-8',
      '-Xlint:-options',      // 屏蔽「source 8 已过时」的噪音
      '-nowarn',
      '-classpath', ANDROID_JAR,
      '-d', classes,
      PATCHED,
      ...rJavaFiles,
    ],
    'javac',
  )
  const classCount = collect(classes, '.class').length
  console.log(`  ${classCount} 个 .class`)

  // ─── 4. d8 ───
  console.log('\n[4/7] d8（.class → classes.dex）')
  run(
    JAVA,
    [
      '-cp', join(BT, 'lib', 'd8.jar'),
      'com.android.tools.r8.D8',
      '--min-api', '21',
      '--lib', ANDROID_JAR,
      '--output', dexDir,
      ...collect(classes, '.class'),
    ],
    'd8',
  )
  const dexFile = join(dexDir, 'classes.dex')
  if (!existsSync(dexFile)) throw new Error('d8 没有产出 classes.dex')
  console.log(`  classes.dex ${(statSync(dexFile).size / 1024).toFixed(1)} KB`)

  // ─── 5. 把 dex 塞进 APK ───
  console.log('\n[5/7] 把 classes.dex 写入 APK')
  // jar uf 可以在已有 zip 上追加/替换条目；classes.dex 必须在包根
  run(JAR, ['uf', unsignedApk, '-C', dexDir, 'classes.dex'], 'jar uf (dex)')
  console.log('  已写入')

  // ─── 6. zipalign ───
  console.log('\n[6/7] zipalign（4 字节对齐）')
  const alignedApk = join(BUILD, 'app-aligned.apk')
  run(
    join(BT, 'zipalign.exe'),
    ['-f', '-p', '4', unsignedApk, alignedApk],
    'zipalign',
  )
  console.log(`  产出 ${(statSync(alignedApk).size / 1024).toFixed(1)} KB`)

  // ─── 7. 签名 ───
  console.log('\n[7/7] apksigner 签名')
  const keystore = join(BUILD, 'debug.keystore')
  const KS_PASS = 'android'
  const KS_ALIAS = 'androiddebugkey'
  if (!existsSync(keystore)) {
    console.log('  生成调试 keystore…')
    run(
      KEYTOOL,
      [
        '-genkeypair',
        '-keystore', keystore,
        '-storepass', KS_PASS,
        '-keypass', KS_PASS,
        '-alias', KS_ALIAS,
        '-keyalg', 'RSA',
        '-keysize', '2048',
        '-validity', '10000',
        '-dname', 'CN=Android Debug,O=Android,C=US',
      ],
      'keytool',
    )
  } else {
    console.log('  复用已有调试 keystore')
  }

  const finalApk = join(OUT, 'atomkgraph-reader.apk')
  copyFileSync(alignedApk, finalApk)
  run(
    JAVA,
    [
      '-jar', join(BT, 'lib', 'apksigner.jar'),
      'sign',
      '--ks', keystore,
      '--ks-pass', `pass:${KS_PASS}`,
      '--ks-key-alias', KS_ALIAS,
      '--key-pass', `pass:${KS_PASS}`,
      '--min-sdk-version', '21',
      finalApk,
    ],
    'apksigner sign',
  )

  // 校验签名，签名无效的手机装不上
  const verify = run(
    JAVA,
    ['-jar', join(BT, 'lib', 'apksigner.jar'), 'verify', '--verbose', finalApk],
    'apksigner verify',
  )
  const okScheme = /Verified using v\d+ scheme[^:]*: true/.test(verify)
  console.log(`  签名校验：${okScheme ? '通过' : '见下方输出'}`)

  const sizeKb = statSync(finalApk).size / 1024
  console.log(`\n✓ APK 已生成：${finalApk}`)
  console.log(`  大小 ${sizeKb.toFixed(1)} KB`)

  // 顺手把签名信息写到旁边，安装出问题时好排查
  writeFileSync(join(OUT, 'apk-info.txt'), verify, 'utf8')
}

main().catch((e) => {
  console.error('\n构建失败：', e?.message ?? e)
  process.exitCode = 1
})
