// 题目列表游标的编解码（R61）。
//
// 为什么不放在 `@atomkgraph/shared/question-order`：那个模块被 `apps/web`
// 打进**浏览器包**，而 base64 编码走 `Buffer`（Node API）。排序键的定义留在 shared
// （前端要用它做本地重排），编解码留在服务端——前端只负责**透传**游标字符串。
//
// 游标是**不透明**的：前端不该解析它、也不该构造它。这样以后改排序键
// （加一列、换方向）不会变成一次前端联调。

import type { QuestionCursor } from '@atomkgraph/shared'

/** 编码成 URL 安全的 base64（无 `+` `/` `=`，可直接放 query string）。 */
export function encodeCursor(row: QuestionCursor): string {
  return Buffer.from(JSON.stringify(row), 'utf8').toString('base64url')
}

/**
 * 解码游标。**任何异常都返回 null**（不抛）。
 *
 * 调用方据此回 400，而不是让一个被手改过 / 被截断的游标把 500 抛到用户面前。
 * 只接受「字符串 / 数字 / null」的值：数组或嵌套对象说明这不是我们发出的游标。
 */
export function decodeCursor(raw: string | undefined | null): QuestionCursor | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const out: QuestionCursor = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || v === null) out[k] = v
      else if (typeof v === 'boolean') out[k] = v ? 1 : 0
      else return null
    }
    return out
  } catch {
    return null
  }
}
