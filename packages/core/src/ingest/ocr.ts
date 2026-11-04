// OCR 侧车封装（docs/15 §四 P4）：扫描 PDF → 逐页文本
//
// 为什么调外部 Python 而不是纯 TS：目标扫描件是 JPEG2000 整页图，仓内 pdfjs 解不开
// （JpxError: OpenJPEG failed to initialize），Pillow 带 jpg_2000 能解；RapidOCR
// （onnxruntime）自带中英文模型、离线免费。tesseract.js 的中文在 150dpi 书上不可用。
//
// 三条约定：
//   1. **引擎缺失不是崩溃**：返回 `available:false` + 原因，由 parseFile 决定是降级（留 warning）
//      还是抛错（requireOcr）。绝不允许「静默当成 OCR 成功」。
//   2. **页级缓存 + 断点续跑**：318 页要跑半小时，中断后必须能从断点继续，不能从第 1 页重来。
//   3. **stdout 只认最后一行 JSON**：pypdf 会往 stdout/stderr 打 "Ignoring wrong pointing object"，
//      解析时必须容错，否则一次告警就把整篇判失败。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export interface OcrPage {
  page: number
  text: string
  chars: number
  lines: number
  /** 平均置信度 0–1。低于 0.7 基本要人工看一眼 */
  conf: number
  images: number
  ms: number
  warnings: string[]
  /** true = 来自页级缓存，本次未真跑 */
  cached?: boolean
}

export interface OcrResult {
  engine: string
  image_scale: number
  pages: OcrPage[]
  pages_done: number
  pages_failed: number
  ms: number
  /** 命中缓存的页数 */
  pages_cached?: number
}

export type OcrErrorCode = 'ENGINE_MISSING' | 'SCRIPT_MISSING' | 'OCR_FAILED' | 'OCR_TIMEOUT' | 'OCR_BAD_OUTPUT'

/**
 * OCR 执行器的形状。`parseFile` 允许注入替代实现（测试用假侧车），
 * 生产默认就是下面的 `ocrPdf`——真实 spawn 子进程。
 */
export type OcrRunner = (filePath: string, opts: OcrOptions) => Promise<OcrResult>

export class OcrError extends Error {
  constructor(
    message: string,
    readonly code: OcrErrorCode,
  ) {
    super(message)
    this.name = 'OcrError'
  }
}

export interface OcrOptions {
  /** 只 OCR 这些页（1-based）。省略 = 全部 */
  pages?: number[]
  /** 放大倍数，默认 2.0（实测 1.5/2.0/2.5 里 2.0 的识别量与置信度最高） */
  scale?: number
  minConf?: number
  /** 页级缓存目录。给了就能断点续跑 */
  cacheDir?: string
  /** 忽略页缓存 */
  force?: boolean
  timeoutMs?: number
  /** 显式指定 python 可执行文件，覆盖 AKG_OCR_PYTHON */
  python?: string
}

/** 默认整篇超时。318 页实测约 5s/页 → 半小时；给 45 分钟余量。 */
const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000

/**
 * 跑一个子进程并收集输出。
 *
 * 导出给 `vision-ocr.ts` 复用：视觉解析同样要 spawn python 侧车（渲染页面），
 * 两份超时/截断/stdout 收集逻辑没必要各写一遍（写两遍就会有一份忘了 kill 子进程）。
 */
export function runProcess(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((res) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill()
        }, opts.timeoutMs)
      : null
    child.stdout?.on('data', (b: Buffer) => (stdout += b.toString('utf8')))
    child.stderr?.on('data', (b: Buffer) => {
      // 只留尾部：pypdf 的 "Ignoring wrong pointing object" 能刷几千行
      stderr = (stderr + b.toString('utf8')).slice(-8000)
    })
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      res({ code: -1, stdout, stderr: `${stderr}\n${e.message}`, timedOut })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      res({ code, stdout, stderr, timedOut })
    })
  })
}

/** 侧车脚本位置：env 覆盖 → cwd 下 → 从模块目录逐级向上找（apps/* 里跑也能找到）。 */
export function resolveScript(): string | null {
  const fromEnv = process.env.AKG_OCR_SCRIPT
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null
  const direct = join(process.cwd(), 'scripts', 'ocr', 'ocr_pdf.py')
  if (existsSync(direct)) return direct
  let dir = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  for (let i = 0; i < 6; i++) {
    const p = join(dir, 'scripts', 'ocr', 'ocr_pdf.py')
    if (existsSync(p)) return p
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

const pythonCache = new Map<string, { ok: boolean; version?: string; reason?: string }>()

/**
 * 探测 python 是否有 rapidocr。
 *
 * 只探测不安装：装什么、装在哪是使用者的事（本机实测系统 python(3.13 portable) 的 pip
 * 对 PyPI 报 403，而 conda 的 python 已有 onnxruntime，故用 AKG_OCR_PYTHON 指过去）。
 */
export async function probePython(python: string, timeoutMs = 30_000): Promise<{ ok: boolean; version?: string; reason?: string }> {
  const hit = pythonCache.get(python)
  if (hit) return hit
  const r = await runProcess(
    python,
    ['-c', 'import rapidocr_onnxruntime as m, sys; print(getattr(m, "__version__", "?"))'],
    { timeoutMs },
  )
  const version = r.stdout.trim().split(/\r?\n/).pop()?.trim()
  const res =
    r.code === 0 && version
      ? { ok: true, version }
      : {
          ok: false,
          reason: `\`${python}\` 不可用或未装 rapidocr-onnxruntime：${(r.stderr || r.stdout).trim().slice(-300) || `exit ${r.code}`}`,
        }
  pythonCache.set(python, res)
  return res
}

/** 依次尝试 env 指定 → python → python3 → py。返回可用命令；全不可用返回 null。 */
export async function resolvePython(explicit?: string): Promise<{ python: string; version: string } | null> {
  const candidates = [explicit, process.env.AKG_OCR_PYTHON, 'python', 'python3', 'py'].filter(
    (x): x is string => typeof x === 'string' && x.trim() !== '',
  )
  const seen = new Set<string>()
  for (const c of candidates) {
    if (seen.has(c)) continue
    seen.add(c)
    const p = await probePython(c)
    if (p.ok) return { python: c, version: p.version ?? '?' }
  }
  return null
}

/** 引擎是否可用（供路由/CLI 提前给可操作提示，而不是等到跑 20 分钟才失败）。 */
export async function ocrStatus(): Promise<{ available: boolean; python?: string; script?: string; reason?: string }> {
  const script = resolveScript()
  if (!script) return { available: false, reason: '找不到 scripts/ocr/ocr_pdf.py（可用 AKG_OCR_SCRIPT 指定）' }
  const py = await resolvePython()
  if (!py) {
    return {
      available: false,
      script,
      reason: '没有可用的 python 环境：需在某个 python 里 pip install rapidocr-onnxruntime，并用 AKG_OCR_PYTHON 指向它',
    }
  }
  return { available: true, python: py.python, script }
}

function parseOutput(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line || !line.startsWith('{')) continue
    try {
      return JSON.parse(line) as Record<string, unknown>
    } catch {
      // 继续往上找（同一次输出里可能有半截 JSON 日志）
    }
  }
  return null
}

/**
 * 对 PDF 指定页跑 OCR。返回逐页文本。
 *
 * 失败语义：单页失败（无图/识别为空）不抛错，页内 `chars=0` + `warnings` 说原因；
 * 只有「引擎缺失 / 脚本缺失 / 整次超时 / 输出不可解析」才抛 OcrError。
 */
export async function ocrPdf(filePath: string, opts: OcrOptions = {}): Promise<OcrResult> {
  const script = resolveScript()
  if (!script) throw new OcrError('找不到 OCR 侧车脚本 scripts/ocr/ocr_pdf.py', 'SCRIPT_MISSING')
  const py = await resolvePython(opts.python)
  if (!py) {
    throw new OcrError(
      '没有可用的 python OCR 环境：需在某个 python 里 pip install rapidocr-onnxruntime，' +
        '并用环境变量 AKG_OCR_PYTHON 指向它（本机为 D:\\Install\\conda\\python.exe）',
      'ENGINE_MISSING',
    )
  }

  const args = [script, '--pdf', resolve(filePath), '--scale', String(opts.scale ?? 2.0)]
  if (opts.minConf !== undefined) args.push('--min-conf', String(opts.minConf))
  if (opts.pages && opts.pages.length) args.push('--pages', opts.pages.join(','))
  if (opts.cacheDir) {
    await mkdir(opts.cacheDir, { recursive: true })
    args.push('--cache-dir', resolve(opts.cacheDir))
  }
  if (opts.force) args.push('--force')

  const r = await runProcess(py.python, args, { timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS })
  if (r.timedOut) {
    throw new OcrError(
      `OCR 超时（>${Math.round((opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s）。` +
        `页级缓存已保住的页下次会跳过；可用 pages 分批续跑`,
      'OCR_TIMEOUT',
    )
  }
  const out = parseOutput(r.stdout)
  if (!out) {
    throw new OcrError(
      `OCR 侧车无有效输出（exit=${r.code}）：${(r.stderr || r.stdout).trim().slice(-500) || '无任何输出'}`,
      'OCR_BAD_OUTPUT',
    )
  }
  if (typeof out.error === 'string' && !Array.isArray(out.pages)) {
    throw new OcrError(out.error, 'OCR_FAILED')
  }
  if (typeof out.error === 'string') {
    // 有 pages 也有 error（全页失败），交给调用方按页处理，但把原因带上
    const pages = (out.pages as OcrPage[]) ?? []
    return {
      engine: String(out.engine ?? 'unknown'),
      image_scale: Number(out.image_scale ?? opts.scale ?? 2.0),
      pages: pages.map((p) => ({ ...p, warnings: p.warnings ?? (out.error ? [String(out.error)] : []) })),
      pages_done: Number(out.pages_done ?? 0),
      pages_failed: Number(out.pages_failed ?? 0),
      ms: Number(out.ms ?? 0),
      pages_cached: pages.filter((p) => p.cached).length,
    }
  }

  const pages = (out.pages as OcrPage[]) ?? []
  return {
    engine: String(out.engine ?? 'unknown'),
    image_scale: Number(out.image_scale ?? opts.scale ?? 2.0),
    pages: pages.map((p) => ({
      page: Number(p.page),
      text: String(p.text ?? ''),
      chars: Number(p.chars ?? String(p.text ?? '').length),
      lines: Number(p.lines ?? 0),
      conf: Number(p.conf ?? 0),
      images: Number(p.images ?? 0),
      ms: Number(p.ms ?? 0),
      warnings: Array.isArray(p.warnings) ? p.warnings : [],
      ...(p.cached ? { cached: true } : {}),
    })),
    pages_done: Number(out.pages_done ?? 0),
    pages_failed: Number(out.pages_failed ?? 0),
    ms: Number(out.ms ?? 0),
    pages_cached: pages.filter((p) => p.cached).length,
  }
}
