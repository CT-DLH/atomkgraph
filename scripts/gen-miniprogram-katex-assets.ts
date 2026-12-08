/**
 * 生成小程序端自带的 KaTeX 字体与样式（一次性，产物已入库，不参与验证）。
 *
 * 为什么不直接 @import @rojer/katex-mini 自带的 index.wxss：
 *   它里面的 @font-face 全部指向 cdnjs.cloudflare.com。小程序的字体请求受
 *   域名白名单限制，且依赖第三方 CDN 意味着离线不可用、内容变更无法控制。
 *   所以把字体文件拷进小程序包内，并把 url() 改成相对本包的路径。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const katexDir = join(root, 'node_modules', '.pnpm', 'katex@0.18.7', 'node_modules', 'katex', 'dist')
if (!existsSync(join(katexDir, 'katex.min.css'))) {
  throw new Error(`找不到 katex dist：${katexDir}`)
}

const outDir = join(root, 'apps', 'miniprogram', 'assets', 'katex')
const fontsDir = join(outDir, 'fonts')
mkdirSync(fontsDir, { recursive: true })

// 只取 woff2：体积小（20 个共 260KB）、现代手机全部支持，
// woff/ttf 是同字体的冗余副本，没必要进包体。
const fonts = readdirSync(join(katexDir, 'fonts')).filter((f) => f.endsWith('.woff2'))
let copied = 0
for (const f of fonts) {
  cpSync(join(katexDir, 'fonts', f), join(fontsDir, f))
  copied++
}

// 把官方 katex.css 里的 url() 改写成相对路径，再写成 .wxss
// （微信只认 .wxss，且样式内容与 CSS 一致）
//
// 关键：官方 CSS 的每个 @font-face 都列了 woff2 + woff + ttf 三种格式。
// 只拷了 woff2 就必须**把另外两种格式的声明整条删掉**，否则 src 里会引用
// 包内不存在的文件，字体加载失败、公式排版退化成系统字体。
let css = readFileSync(join(katexDir, 'katex.css'), 'utf8')

// 先把 url(...) 统一归一化，再逐条 @font-face 重写
css = css.replace(/@font-face\s*\{[^}]*\}/g, (block) => {
  const src = /src\s*:\s*([^;]+);/.exec(block)
  if (!src) return block

  // 拆出各个 url，只保留 woff2
  const kept: string[] = []
  for (const m of src[1].matchAll(/url\(([^)]*)\)/g)) {
    const raw = m[1].replace(/['"]/g, '')
    if (raw.endsWith('.woff2')) {
      kept.push(`url("./fonts/${raw.split('/').pop()}") format("woff2")`)
    }
  }
  if (!kept.length) return block
  return block.replace(/src\s*:\s*[^;]+;/, `src: ${kept.join(', ')};`)
})

writeFileSync(join(outDir, 'katex.wxss'), css, 'utf8')

// 自检：wxss 里引用的每个字体文件都必须真实存在。
// 少了这一步，「改格式却漏删 woff/ttf 声明」这类错误要等真机上公式排版退化才会被发现。
const wxss = readFileSync(join(outDir, 'katex.wxss'), 'utf8')
const referenced = new Set<string>()
for (const m of wxss.matchAll(/url\("([^"]+)"\)/g)) {
  const p = m[1]
  if (p.startsWith('./fonts/')) referenced.add(p.replace('./fonts/', ''))
}
const missing = [...referenced].filter((f) => !existsSync(join(fontsDir, f)))
if (missing.length) {
  throw new Error(`wxss 引用了不存在的字体文件：${missing.slice(0, 5).join(', ')}（共 ${missing.length} 个）`)
}
const external = [...wxss.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/g)]
  .map((m) => m[1])
  .find((u) => /^https?:\/\//.test(u))
if (external) {
  throw new Error(`wxss 里仍含外部 URL 引用：${external}（小程序受域名白名单限制，必须本地化）`)
}

console.log(`字体文件 ${copied} 个 → apps/miniprogram/assets/katex/fonts/`)
console.log(`样式 → apps/miniprogram/assets/katex/katex.wxss（引用 ${referenced.size} 个字体，全部存在 ✓，无外部 URL ✓）`)
const rel = relative(root, outDir)
console.log(`小程序内引用路径：./${rel}/katex.wxss`)
