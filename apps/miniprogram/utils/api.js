/**
 * 后端 API 封装（薄客户端，与 web / MCP 用同一套 HTTP 接口）。
 *
 * 约定：
 * - 统一走 `wx.request`，`fail` / 非 2xx 都转成 reject(Error)，页面只需 catch 一次。
 * - 错误信息带上 HTTP 状态码与后端给的 error 文案，避免只看到「请求失败」。
 * - 不做自动重试：读接口便宜，但用户可能只是没开电脑；让他自己下拉刷新更可控。
 */
const { BASE_URL, TIMEOUT } = require('../config.js')

/**
 * 发一个请求。
 * @param {string} method GET/POST/PATCH/DELETE
 * @param {string} path 以 / 开头的路径，如 /api/knowledge/outline
 * @param {object} [data] POST 时的 JSON body；GET 时自动转成 query
 * @returns {Promise<any>}
 */
function request(method, path, data) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: BASE_URL + path,
      method,
      data,
      timeout: TIMEOUT,
      header: { 'content-type': 'application/json' },
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data)
          return
        }
        // 后端错误体形如 { error: '...', code: '...' }
        const body = res.data || {}
        const msg = body.error || body.message || `HTTP ${res.statusCode}`
        const err = new Error(msg)
        err.httpStatus = res.statusCode
        err.code = body.code
        err.detail = body
        reject(err)
      },
      fail(e) {
        // 网络层失败：最常见的是后端没启动、手机与电脑不在同一网络
        const err = new Error(
          (e && e.errMsg) ||
            '网络请求失败：请确认后端已启动，且手机与电脑在同一网络（详见 apps/miniprogram/README.md）',
        )
        err.network = true
        reject(err)
      },
    })
  })
}

/** 把对象拼成 query string（跳过 undefined/null/空串）。 */
function qs(params) {
  if (!params) return ''
  const parts = []
  Object.keys(params).forEach((k) => {
    const v = params[k]
    if (v === undefined || v === null || v === '') return
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)))
  })
  return parts.length ? '?' + parts.join('&') : ''
}

const api = {
  /** 健康检查：用于首页判断后端是否可达。注意路径是 /health（不带 /api）。 */
  health: () => request('GET', '/health'),

  // ---- 知识点 ----
  /**
   * 树视图（瘦身版，不含正文）。
   * @param {{rootId?:string, depth?:number, children?:number, filter?:string}} opts
   *   depth 省略 = 后端默认 2 层；children 省略 = 每节点 20 个。
   */
  outline(opts) {
    const o = opts || {}
    return request(
      'GET',
      '/api/knowledge/outline' +
        qs({
          rootId: o.rootId,
          depth: o.depth,
          children: o.children,
          filter: o.filter,
        }),
    )
  },

  /** 知识点详情：{ knowledge, relations, tags, children, md_check }。 */
  knowledgeDetail: (id) => request('GET', '/api/knowledge/' + encodeURIComponent(id)),

  /** 面包屑（根 → 当前）。 */
  knowledgePath: (id) => request('GET', '/api/knowledge/' + encodeURIComponent(id) + '/path'),

  /** 记录一次阅读（SM-2 的 read_count 与停留时长，后端有 1 小时冷却）。 */
  recordRead: (id, durationSec) =>
    request('POST', '/api/knowledge/' + encodeURIComponent(id) + '/read', {
      durationSec: durationSec || 0,
    }),

  /**
   * 某知识点的配套题目。
   * @param {string} id 知识点 id
   * @param {{limit?:number, mode?:string}} opts mode='summary' 时不带正文（列表页用）
   */
  knowledgeQuestions(id, opts) {
    const o = opts || {}
    return request(
      'GET',
      '/api/knowledge/' +
        encodeURIComponent(id) +
        '/questions' +
        qs({ limit: o.limit, mode: o.mode, with_total: 1 }),
    )
  },

  // ---- 做题 ----
  /** 单题详情（含答案/解析——做题页交卷后才展示）。 */
  questionDetail: (id) => request('GET', '/api/questions/' + encodeURIComponent(id)),

  /**
   * 交卷批改。
   * @param {string} questionId
   * @param {string} answer 选择题填字母（单选 'A'，多选 'ABC'）
   * @param {number} [durationSec]
   */
  answer: (questionId, answer, durationSec) =>
    request('POST', '/api/quiz/answer', {
      question_id: questionId,
      answer,
      duration: durationSec,
    }),

  /** 按知识点随机抽题。 */
  drawQuestions(knowledgeIds, count) {
    return request(
      'GET',
      '/api/quiz/draw' + qs({ knowledgeIds: (knowledgeIds || []).join(','), count: count || 10 }),
    )
  }
}

module.exports = { api, request, qs, BASE_URL }
