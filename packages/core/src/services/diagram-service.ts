// 图表渲染服务（R57）：把 ```mermaid / ```d2 / ```tikz 源码渲染成**自包含 SVG**。
//
// 为什么三种引擎都放服务端、而不是「网页各自画」
// ────────────────────────────────────────────
// 1. **网页与 PDF 必须是同一张图**。这和「同一套 Markdown 规则」是同一条原则：
//    若网页用浏览器里的 mermaid 重画一遍，导出件与页面就会在字体、布局、主题上分叉，
//    用户看到「页面是对的、导出的坏了」，反过来查却在渲染器上找不到差异。
// 2. tikz 根本没法在浏览器里画（要 TeX 引擎）；d2 的 wasm 4 MB、mermaid 5 MB，
//    塞进前端 bundle 只换来「省一次请求」，还拖慢首屏。
// 所以：**服务端渲染一次 → 落盘缓存 → 网页与 PDF 按 hash 取同一份 SVG**。
//
// 缓存
// ────
// key = sha256(DIAGRAM_RENDER_VERSION + type + code) → `<cacheDir>/<hash>.svg`。
// **版本号是必须的**：引擎升级 / 主题调整后，旧 SVG 依然「能取到」，但已是过时画法；
// 不 bump 版本就会出现「改了渲染代码、页面纹丝不动」——这是最难查的一类回归。
//
// 三条引擎路径
// ────────────
// - mermaid：起一个无头 Chrome，注入 `mermaid.min.js`，在页面里 `mermaid.render()`。
//   mermaid 是纯 DOM 库，Node 里跑会 `document is not defined`，必须借浏览器。
// - d2：官方 `@terrastruct/d2` 是 wasm 包装（无二进制下载，代理友好），
//   `new D2()` → `compile()` → `render()`。它内部起 worker 线程，进程存活期间复用。
// - tikz：`xelatex -no-pdf` 出 XDV → `dvisvgm --no-fonts` 出**字形转路径**的 SVG
//   （自包含，不依赖目标机装 TeX 字体）。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import type { DiagramLang } from '@atomkgraph/shared'
import { findBrowser } from './browser.js'

/**
 * 渲染版本号。**改动任何渲染逻辑（引擎版本、主题、字体、包装模板）都要 ++**，
 * 否则磁盘缓存会一直吐旧 SVG。
 */
export const DIAGRAM_RENDER_VERSION = 'r57.1'

export interface DiagramRenderResult {
  svg: string
  hash: string
  /** 是否命中磁盘缓存（false = 本次真渲染）。 */
  cached: boolean
  /** 实际耗时（毫秒），便于日志观察。 */
  ms: number
}

export interface DiagramServiceOptions {
  /** SVG 缓存目录。默认仓库根 `.cache/diagrams`。 */
  cacheDir?: string
  /** 显式指定浏览器（mermaid 用）。默认自动探测 Chrome/Edge。 */
  chromePath?: string
  /** TeX Live 的 bin 目录（含 xelatex / dvisvgm）。默认 `AKG_TEXLIVE_BIN` 或常见路径。 */
  texBin?: string
}

/** 默认缓存目录：往上找 `pnpm-workspace.yaml` 当根（与解析缓存同口径，不随 cwd 漂移）。 */
export function defaultDiagramCacheDir(): string {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return join(dir, '.cache', 'diagrams')
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return join(process.cwd(), '.cache', 'diagrams')
}

const CJK_FONT_STACK =
  '"Microsoft YaHei","PingFang SC","Hiragino Sans GB","Source Han Sans SC","Noto Sans CJK SC",sans-serif'

/** `standalone` 文档前导：矢量图 + 中文（xeCJK）。tikz 代码若自带 `\documentclass` 则原样用。 */
function tikzDocument(code: string): string {
  if (/\\documentclass\b/.test(code)) return code
  const font = process.env.AKG_TIKZ_CJK_FONT ?? 'SimHei'
  return [
    '\\documentclass[border=4pt]{standalone}',
    '\\usepackage{tikz}',
    '\\usetikzlibrary{arrows.meta,positioning,calc,decorations.pathreplacing,shapes.geometric}',
    '\\usepackage{amsmath,amssymb}',
    '\\usepackage{xeCJK}',
    `\\setCJKmainfont{${font}}`,
    '\\begin{document}',
    code,
    '\\end{document}',
    '',
  ].join('\n')
}

/** 找一个能跑的 TeX bin 目录（含 xelatex 与 dvisvgm）。 */
export function resolveTexBin(explicit?: string): string {
  const exe = process.platform === 'win32' ? '.exe' : ''
  const has = (bin: string) => existsSync(join(bin, `xelatex${exe}`)) && existsSync(join(bin, `dvisvgm${exe}`))
  const candidates = [
    explicit,
    process.env.AKG_TEXLIVE_BIN,
    'D:/Install/texlive/bin/windows',
    'C:/texlive/2026/bin/windows',
    '/usr/local/texlive/2026/bin/x86_64-linux',
    '/usr/bin',
  ].filter((x): x is string => Boolean(x && x.trim()))
  for (const bin of candidates) {
    try {
      if (has(bin)) return bin
    } catch {
      /* 权限问题当作不存在 */
    }
  }
  throw new Error(
    '未找到 TeX 引擎（需要 xelatex 与 dvisvgm）。设 AKG_TEXLIVE_BIN 指向 TeX Live 的 bin 目录，或用 --tex-bin 传入。',
  )
}

export class DiagramService {
  private readonly cacheDir: string
  private readonly chromePath?: string
  private readonly texBin?: string

  /** mermaid 专用的常驻无头浏览器（惰性创建，进程存活期间复用）。 */
  private mBrowser: import('puppeteer-core').Browser | null = null
  private mPage: import('puppeteer-core').Page | null = null
  private mermaidJsCache: string | null = null

  /** d2 的 wasm 实例（惰性创建）。它内部起 worker，复用即可。 */
  private d2inst: { compile: (s: string, o?: unknown) => Promise<{ diagram: unknown }>; render: (d: unknown, o?: unknown) => Promise<string> } | null = null

  constructor(opts: DiagramServiceOptions = {}) {
    this.cacheDir = opts.cacheDir ?? defaultDiagramCacheDir()
    this.chromePath = opts.chromePath
    this.texBin = opts.texBin
  }

  /** 缓存文件路径（便于测试断言与排查）。 */
  cachePathFor(lang: DiagramLang, code: string): string {
    return join(this.cacheDir, `${this.hashOf(lang, code)}.svg`)
  }

  private hashOf(lang: DiagramLang, code: string): string {
    return createHash('sha256')
      .update(`${DIAGRAM_RENDER_VERSION}\u0000${lang}\u0000${code}`)
      .digest('hex')
      .slice(0, 32)
  }

  /**
   * 渲染一张图。命中磁盘缓存则直接返回（`cached: true`）。
   *
   * 失败会**抛出**（不静默降级为空图）：调用方各自决定怎么呈现错误
   * —— 网页显示错误提示、PDF 内联一段说明，都好过「页面上一片空白」。
   */
  async render(lang: DiagramLang, code: string): Promise<DiagramRenderResult> {
    const src = code.replace(/\r\n/g, '\n').replace(/\s+$/, '')
    const hash = this.hashOf(lang, src)
    const path = join(this.cacheDir, `${hash}.svg`)
    if (existsSync(path)) {
      return { svg: readFileSync(path, 'utf8'), hash, cached: true, ms: 0 }
    }

    const t0 = Date.now()
    let svg: string
    if (lang === 'mermaid') svg = await this.renderMermaid(src)
    else if (lang === 'd2') svg = await this.renderD2(src)
    else if (lang === 'tikz') svg = await this.renderTikz(src)
    else throw new Error(`不支持的图表类型：${lang}`)

    svg = this.normalizeSvg(svg)
    mkdirSync(this.cacheDir, { recursive: true })
    writeFileSync(path, svg, 'utf8')
    return { svg, hash, cached: false, ms: Date.now() - t0 }
  }

  /** 读缓存（供 `GET /api/diagram/:hash` 与 PDF 二次取用）；不存在返回 null。 */
  readCache(hash: string): string | null {
    if (!/^[0-9a-f]{8,64}$/.test(hash)) return null
    const p = join(this.cacheDir, `${hash}.svg`)
    return existsSync(p) ? readFileSync(p, 'utf8') : null
  }

  /**
   * 统一的 SVG 后处理：
   * - 去掉 XML 声明（内联进 HTML 时多余，某些解析器还会残留一行空白）；
   * - 补 `role="img"`（可访问性）。
   */
  private normalizeSvg(svg: string): string {
    let s = svg.trim()
    s = s.replace(/^<\?xml[^>]*\?>\s*/i, '')
    if (/^<svg/.test(s) && !/role=/.test(s.slice(0, 200))) {
      s = s.replace(/^<svg/, '<svg role="img"')
    }
    return s
  }

  // ── mermaid ────────────────────────────────────────────────

  private mermaidJs(): string {
    if (this.mermaidJsCache) return this.mermaidJsCache
    const require = createRequire(import.meta.url)
    this.mermaidJsCache = readFileSync(require.resolve('mermaid/dist/mermaid.min.js'), 'utf8')
    return this.mermaidJsCache
  }

  private async mermaidPage(): Promise<import('puppeteer-core').Page> {
    if (this.mPage) return this.mPage
    const puppeteer = await import('puppeteer-core')
    this.mBrowser = await puppeteer.default.launch({
      executablePath: findBrowser(this.chromePath),
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none'],
    })
    const page = await this.mBrowser.newPage()
    await page.setContent('<!doctype html><html><body></body></html>', { waitUntil: 'load', timeout: 60000 })
    await page.addScriptTag({ content: this.mermaidJs() })
    this.mPage = page
    return page
  }

  private async renderMermaid(code: string): Promise<string> {
    const page = await this.mermaidPage()
    const id = 'akg-mmd-' + Math.random().toString(36).slice(2, 10)
    const out = await page.evaluate(
      async (args: { src: string; id: string; font: string }) => {
        const w = window as unknown as { mermaid?: { initialize(o: unknown): void; render(id: string, s: string): Promise<{ svg: string }> } }
        const m = w.mermaid
        if (!m) return { err: 'mermaid 未加载' }
        m.initialize({
          startOnLoad: false,
          securityLevel: 'loose',
          theme: 'neutral',
          fontFamily: args.font,
          flowchart: { htmlLabels: true, useMaxWidth: true },
        })
        try {
          const r = await m.render(args.id, args.src)
          return { svg: r.svg }
        } catch (e) {
          return { err: String((e as Error).message ?? e).slice(0, 400) }
        }
      },
      { src: code, id, font: CJK_FONT_STACK },
    )
    if ('err' in out && out.err) throw new Error(`mermaid 渲染失败：${out.err}`)
    return (out as { svg: string }).svg
  }

  // ── d2 ─────────────────────────────────────────────────────

  private async getD2() {
    if (this.d2inst) return this.d2inst
    const mod = (await import('@terrastruct/d2')) as unknown as {
      D2: new () => DiagramService['d2inst']
    }
    this.d2inst = new mod.D2()
    return this.d2inst
  }

  private async renderD2(code: string): Promise<string> {
    const d2 = await this.getD2()
    if (!d2) throw new Error('d2 未初始化')
    const compiled = await d2.compile(code, { layout: 'dagre' })
    const svg = await d2.render(compiled.diagram, { noXMLTag: true, pad: 16, themeID: 0 })
    if (!svg || !svg.includes('<svg')) throw new Error('d2 渲染没有产出 SVG')
    return svg
  }

  // ── tikz ───────────────────────────────────────────────────

  private async renderTikz(code: string): Promise<string> {
    const bin = resolveTexBin(this.texBin)
    const exe = process.platform === 'win32' ? '.exe' : ''
    const dir = await mkdtemp(join(tmpdir(), 'akg-tikz-'))
    try {
      const texPath = join(dir, 'fig.tex')
      writeFileSync(texPath, tikzDocument(code), 'utf8')
      const env = { ...process.env, PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` }

      const x = spawnSync(join(bin, `xelatex${exe}`), ['-no-pdf', '-interaction=nonstopmode', '-halt-on-error', 'fig.tex'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        timeout: 120000,
      })
      if (x.status !== 0 || !existsSync(join(dir, 'fig.xdv'))) {
        const log = readFileSync(join(dir, 'fig.log'), 'utf8').split('\n').slice(-12).join('\n')
        throw new Error(`tikz 编译失败（xelatex exit=${x.status}）：\n${log || x.stdout || x.stderr}`)
      }

      const d = spawnSync(join(bin, `dvisvgm${exe}`), ['--no-fonts', '--exact-bbox', 'fig.xdv', '-o', 'fig.svg'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        timeout: 120000,
      })
      if (d.status !== 0 || !existsSync(join(dir, 'fig.svg'))) {
        throw new Error(`tikz 转 SVG 失败（dvisvgm exit=${d.status}）：${d.stderr || d.stdout}`)
      }
      return readFileSync(join(dir, 'fig.svg'), 'utf8')
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** 关闭常驻资源（测试 / 优雅退出时调用）。 */
  async dispose(): Promise<void> {
    if (this.mBrowser) {
      await this.mBrowser.close().catch(() => {})
      this.mBrowser = null
      this.mPage = null
    }
    this.d2inst = null
  }
}