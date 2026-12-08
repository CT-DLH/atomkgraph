/**
 * 手机端 demo（浏览器直接打开，无需微信开发者工具）。
 *
 * 与微信小程序共用同一份 Markdown 解析器（/demo/markdown.js 就是
 * apps/miniprogram/utils/markdown.js 的托管副本），所以两端渲染结果一致。
 * 这里只负责：路由切换、DOM 渲染、事件绑定。
 *
 * 无框架、无构建：直接用浏览器原生 API，改完刷新即可看到效果。
 */
;(function () {
  'use strict'

  var MD = window.AKMarkdown
  if (!MD) {
    document.getElementById('app').innerHTML =
      '<div class="loading">markdown.js 未加载，请确认 /demo/markdown.js 可访问</div>'
    return
  }

  // ---------------------------------------------------------------------------
  // 状态
  // ---------------------------------------------------------------------------

  var state = {
    view: 'tree', // tree | detail | quiz
    loading: true,
    error: '',

    // 树
    rows: [],
    /** 后端原始 outline 树（折叠/展开时用它本地重算可见行，不再重新请求） */
    roots: [],
    collapsed: {},
    total: 0,

    // 详情
    detail: null,
    breadcrumb: [],

    // 做题
    queue: [],
    qIndex: 0,
    submitted: false,
    submitting: false,
    selected: [],
    textAnswer: '',
    lastResult: null,
    quizKnowledgeId: '',
  }

  var app = document.getElementById('app')

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------

  /** HTML 转义（所有来自库的文本都必须过这里，防止正文里的标签被执行）。 */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  /** 把 Markdown 转成可直接插入的 HTML（复用小程序的节点树 + nodesToHtml）。 */
  function md(markdown) {
    try {
      return MD.nodesToHtml(MD.markdownToNodes(markdown || ''))
    } catch (e) {
      // 渲染失败不能让整页白掉：退化成纯文本
      return '<div style="white-space:pre-wrap">' + esc(markdown || '') + '</div>'
    }
  }

  /** 后端请求（同源，无需 CORS 配置）。 */
  function api(method, path, body) {
    var opt = { method: method, headers: { 'content-type': 'application/json' } }
    if (body !== undefined) opt.body = JSON.stringify(body)
    return fetch(path, opt).then(function (res) {
      return res.json().catch(function () {
        return null
      }).then(function (data) {
        if (!res.ok) {
          var msg = (data && (data.error || data.message)) || 'HTTP ' + res.status
          var err = new Error(msg)
          err.status = res.status
          throw err
        }
        return data
      })
    })
  }

  /**
   * 把后端归一化后的答案转成**给人看**的形态。
   *
   * 后端 normalizeText 会把答案转小写（'B' → 'b'）、多选题归成 'a,b,c'。
   * 直接显示会与页面上的选项标签（大写 A/B/C）对不上，用户看不懂
   * 「正确答案 c」指的是哪个选项。这里还原成大写字母 + 顿号分隔。
   * 判断题的 true/false 也还原成「正确/错误」。
   */
  function displayAnswer(q, raw) {
    var s = String(raw == null ? '' : raw)
    if (q.input === 'judge') {
      var n = s.trim().toLowerCase()
      if (n === 'true') return '正确'
      if (n === 'false') return '错误'
      return s
    }
    if (q.input === 'choice') {
      var letters = s
        .toUpperCase()
        .replace(/[^A-Z]/g, '')
        .split('')
        .filter(function (c, i, arr) {
          return arr.indexOf(c) === i
        })
      return letters.length ? letters.join('、') : s
    }
    // 简答/计算：原文照显（不要动用户的算式）
    return s
  }

  /** 选项下标 → 字母。 */
  function letter(i) {
    return String.fromCharCode(65 + i)
  }

  var TYPE_UI = {
    single: { label: '单选', input: 'choice' },
    multiple: { label: '多选', input: 'choice' },
    judge: { label: '判断', input: 'judge' },
    short: { label: '简答', input: 'text' },
  }

  /**
   * 把后端题目转成渲染形状。
   * 与小程序 quiz.js 的 normalizeQuestion 保持一致（选项预置 picked/isAnswer）。
   */
  function normalizeQuestion(q) {
    var ui = TYPE_UI[q.type] || { label: '题目', input: 'text' }
    var input = ui.input
    var options

    if (input === 'judge') {
      options = [
        { key: 'true', label: '✓', text: '正确', picked: false, isAnswer: false },
        { key: 'false', label: '✕', text: '错误', picked: false, isAnswer: false },
      ]
    } else if (input === 'choice') {
      options = (q.options || []).map(function (text, i) {
        return {
          key: letter(i),
          label: letter(i),
          text: text,
          picked: false,
          isAnswer: false,
        }
      })
    } else {
      options = []
    }

    return {
      id: q.question_id,
      type: q.type,
      typeLabel: ui.label,
      input: input,
      contentHtml: md(q.content || ''),
      options: options,
      answer: q.answer || '',
      analysisHtml: md(q.analysis || ''),
      pitfallHtml: md(q.pitfall || ''),
    }
  }

  /**
   * 解析后端规范化后的答案 → 要高亮的选项 key。
   * 与小程序 quiz.js 的 parseAnswerKeys 完全一致：
   * 多选 'ABC' 归一成 'a,b,c'，判断 '对' 归一成 'true'。
   */
  function parseAnswerKeys(input, expectedRaw) {
    if (input === 'judge') {
      var norm = String(expectedRaw == null ? '' : expectedRaw).trim().toLowerCase()
      if (norm === 'true') return ['true']
      if (norm === 'false') return ['false']
      return []
    }
    return String(expectedRaw == null ? '' : expectedRaw)
      .toUpperCase()
      .replace(/[^A-Z]/g, '')
      .split('')
      .filter(function (c, i, arr) {
        return arr.indexOf(c) === i
      })
  }

  // ---------------------------------------------------------------------------
  // 渲染：知识点树
  // ---------------------------------------------------------------------------

  /**
   * 默认折叠策略：只展开前 2 层。
   *
   * 库里 1900+ 节点，全展开是 1925 行——手机上要滑几十屏才能看到第 3 个根节点，
   * 树结构本身也看不出来（全是同级行）。只展开到第 2 层，既能看到分支结构，
   * 又不至于把用户埋在列表里。
   */
  var AUTO_EXPAND_DEPTH = 2

  /** 把嵌套 outline 拍平成可见行（折叠状态决定子节点是否出现）。 */
  function flatten(nodes, depth, out) {
    ;(nodes || []).forEach(function (n) {
      var hasKids = (n.child_count || 0) > 0
      // 默认折叠：未显式展开过的节点，深度 >= AUTO_EXPAND_DEPTH 就收起
      var collapsedState = state.collapsed[n.id]
      var isCollapsed = collapsedState === undefined ? depth >= AUTO_EXPAND_DEPTH : !!collapsedState

      out.push({
        id: n.id,
        title: n.title,
        depth: depth,
        padLeft: 12 + depth * 16,
        hasKids: hasKids,
        collapsed: isCollapsed,
        childCount: n.child_count || 0,
        isOrphan: !!n.is_orphan,
      })
      if (hasKids && !isCollapsed && n.children && n.children.length) {
        flatten(n.children, depth + 1, out)
      }
    })
    return out
  }

  function renderTree() {
    if (state.error) {
      app.innerHTML =
        '<div class="page"><div class="error-box">' +
        '<div class="error-title">连不上后端</div>' +
        '<div>' + esc(state.error) + '</div>' +
        '<div class="error-tip">请确认后端已启动（pnpm dev:server）</div>' +
        '</div></div>'
      return
    }
    if (state.loading) {
      app.innerHTML = '<div class="loading">加载中…</div>'
      return
    }

    var html = '<div class="page">'
    html +=
      '<div class="card" style="display:flex;align-items:center;justify-content:space-between;">' +
      '<div><div style="font-size:16px;font-weight:600;">知识点</div>' +
      '<div class="tree-meta">共 ' + state.total + ' 个 · 点箭头展开</div></div>' +
      '<div class="tag">阅读</div></div>'

    if (!state.rows.length) {
      html +=
        '<div class="card center"><div class="empty-title">还没有知识点</div>' +
        '<div class="empty-hint">到网页端录入内容后，这里就会出现。</div></div>'
    } else {
      html += '<div class="card" style="padding:4px 0;">'
      state.rows.forEach(function (r) {
        html +=
          '<div class="tree-row" style="padding-left:' + r.padLeft + 'px;">' +
          (r.hasKids
            ? '<div class="tree-arrow" data-toggle="' + esc(r.id) + '">' + (r.collapsed ? '▸' : '▾') + '</div>'
            : '<div class="tree-arrow empty">·</div>') +
          '<div class="tree-main" data-open="' + esc(r.id) + '">' +
          '<div class="tree-title' + (r.isOrphan ? ' orphan' : '') + '">' + esc(r.title) + '</div>' +
          (r.hasKids && r.collapsed ? '<div class="tree-meta">' + r.childCount + ' 个子节点</div>' : '') +
          '</div></div>'
      })
      html += '</div>'
    }
    html += '</div>'
    app.innerHTML = html
  }

  // ---------------------------------------------------------------------------
  // 渲染：详情
  // ---------------------------------------------------------------------------

  function renderDetail() {
    if (state.error) {
      app.innerHTML =
        '<div class="topbar"><button class="back-btn" data-back="1">‹</button>' +
        '<div class="topbar-title">知识点</div></div>' +
        '<div class="page"><div class="error-box">' +
        '<div class="error-title">加载失败</div><div>' + esc(state.error) + '</div></div></div>'
      return
    }
    if (state.loading || !state.detail) {
      app.innerHTML =
        '<div class="topbar"><button class="back-btn" data-back="1">‹</button>' +
        '<div class="topbar-title">知识点</div></div><div class="loading">加载中…</div>'
      return
    }

    var k = state.detail.knowledge
    var tags = (state.detail.tags || [])
      .map(function (t) {
        return t.name
      })
      .filter(Boolean)
    var TYPE_LABEL = {
      mechanism: '机制',
      derivation: '推导',
      fact: '事实',
      argument: '论述',
      skill: '技能',
    }

    var html = ''
    html +=
      '<div class="topbar"><button class="back-btn" data-back="1">‹</button>' +
      '<div class="topbar-title">' + esc(k.title || '知识点') + '</div></div>'

    html += '<div class="page">'

    // 面包屑
    if (state.breadcrumb.length > 1) {
      html += '<div class="crumb">'
      state.breadcrumb.forEach(function (b, i) {
        var isLast = i === state.breadcrumb.length - 1
        html +=
          '<span class="crumb-item' + (isLast ? ' current' : '') + '"' +
          (isLast ? '' : ' data-crumb="' + i + '"') + '>' + esc(b.title) + '</span>'
        if (!isLast) html += '<span class="crumb-sep">›</span>'
      })
      html += '</div>'
    }

    html += '<div class="card">'
    html += '<h1 class="article-title">' + esc(k.title || '') + '</h1>'

    var typeLabel = TYPE_LABEL[k.knowledge_type]
    if (typeLabel || tags.length) {
      html += '<div>'
      if (typeLabel) html += '<span class="tag">' + esc(typeLabel) + '</span>'
      tags.forEach(function (t) {
        html += '<span class="tag">' + esc(t) + '</span>'
      })
      html += '</div>'
    }

    if (k.content && k.content.trim()) {
      html += '<div class="content">' + md(k.content) + '</div>'
    } else {
      html += '<div class="empty-hint" style="margin-top:14px;">这个知识点还没有正文内容。</div>'
    }
    html += '</div>'

    // 子知识点：必须能从详情页往下走。
    // 否则用户点进「数学」只看到一句话，想找「微积分」只能返回树里翻——
    // 树有 1900+ 行，这一步实际上等于走不通。
    var kids = state.detail.children || []
    if (kids.length) {
      html += '<div class="card" style="padding:4px 0;">'
      html +=
        '<div style="padding:12px 16px 6px;font-size:12.5px;font-weight:600;color:#6b7280;">' +
        '子知识点（' + kids.length + '）</div>'
      kids.forEach(function (c) {
        html +=
          '<div class="tree-row" style="padding-left:16px;">' +
          '<div class="tree-main" data-open="' + esc(c.knowledge_id) + '">' +
          '<div class="tree-title">' + esc(c.title) + '</div></div>' +
          '<div class="entry-arrow" style="padding-right:8px;">›</div></div>'
      })
      html += '</div>'
    }

    // 做题入口
    var qn = state.detail.questionCount || 0
    html +=
      '<div class="card entry" data-quiz="1">' +
      '<div><div class="entry-title">做练习</div>' +
      '<div class="entry-sub">' +
      (qn > 0 ? '本知识点有 ' + qn + ' 道题' : '本知识点暂无题目') +
      '</div></div><div class="entry-arrow">›</div></div>'

    html += '</div>'
    app.innerHTML = html
  }

  // ---------------------------------------------------------------------------
  // 渲染：做题
  // ---------------------------------------------------------------------------

  function renderQuiz() {
    var back =
      '<div class="topbar"><button class="back-btn" data-back="1">‹</button>' +
      '<div class="topbar-title">做题</div></div>'

    if (state.error) {
      app.innerHTML =
        back +
        '<div class="page"><div class="error-box">' +
        '<div class="error-title">加载失败</div><div>' + esc(state.error) + '</div></div></div>'
      return
    }
    if (state.loading) {
      app.innerHTML = back + '<div class="loading">抽题中…</div>'
      return
    }
    if (!state.queue.length) {
      app.innerHTML =
        back +
        '<div class="page"><div class="card center">' +
        '<div class="empty-title">这个知识点还没有题目</div>' +
        '<div class="empty-hint">可以返回阅读正文，或到子知识点里找题。</div></div></div>'
      return
    }

    var q = state.queue[state.qIndex]
    var isLast = state.qIndex + 1 >= state.queue.length

    var html = back + '<div class="page">'
    html +=
      '<div class="progress-bar"><div>第 ' + (state.qIndex + 1) + ' / ' + state.queue.length + ' 题</div>' +
      '<div class="progress-type">' + esc(q.typeLabel) + '</div></div>'

    html += '<div class="card">'
    html += '<div class="stem">' + q.contentHtml + '</div>'

    if (q.input === 'choice' || q.input === 'judge') {
      q.options.forEach(function (o) {
        html +=
          '<div class="option' + (o.picked ? ' picked' : '') + (o.isAnswer ? ' is-answer' : '') +
          '" data-pick="' + esc(o.key) + '">' +
          '<div class="option-key">' + esc(o.label) + '</div>' +
          '<div class="option-text">' + (q.input === 'judge' ? esc(o.text) : md(o.text)) + '</div>' +
          '</div>'
      })
    } else {
      html +=
        '<textarea class="answer-input" id="answer-input" placeholder="在这里作答（可直接写算式）"' +
        (state.submitted ? ' disabled' : '') + '>' + esc(state.textAnswer) + '</textarea>'
    }
    html += '</div>'

    // 判分结果
    if (state.submitted && state.lastResult) {
      var r = state.lastResult
      var cls = r.correct === true ? 'ok' : r.correct === null ? 'neutral' : 'bad'
      var text =
        r.correct === null ? '已提交，此题需人工判分' : r.correct ? '回答正确' : '回答错误'

      html += '<div class="card">'
      html += '<div class="result ' + cls + '">' + text + '</div>'

      if (r.expected) {
        html +=
          '<div class="answer-line"><div class="answer-label">正确答案</div>' +
          '<div class="answer-value">' + esc(r.expected) + '</div></div>'
      }
      if (!r.correct && r.got) {
        html +=
          '<div class="answer-line"><div class="answer-label">你的作答</div>' +
          '<div class="answer-value">' + esc(r.got) + '</div></div>'
      }
      if (r.addedToWrongSet) {
        html += '<div class="wrong-hint">已加入错题集，之后可重点复习</div>'
      }
      if (q.analysisHtml) {
        html +=
          '<div class="analysis"><div class="section-title">解析</div>' + q.analysisHtml + '</div>'
      }
      if (q.pitfallHtml) {
        html +=
          '<div class="analysis pitfall"><div class="section-title">易错点</div>' +
          q.pitfallHtml + '</div>'
      }
      html += '</div>'
    }

    // 操作按钮
    if (!state.submitted) {
      var canSubmit = q.input === 'text' ? state.textAnswer.trim().length > 0 : state.selected.length > 0
      html +=
        '<button class="btn btn-primary' + (canSubmit ? '' : ' disabled') + '" data-submit="1">' +
        (state.submitting ? '批改中…' : '提交') + '</button>'
    } else {
      html += '<button class="btn btn-primary" data-next="1">' + (isLast ? '完成本轮' : '下一题') + '</button>'
    }

    html += '</div>'
    app.innerHTML = html
  }

  // ---------------------------------------------------------------------------
  // 渲染总入口
  // ---------------------------------------------------------------------------

  function render() {
    if (state.view === 'tree') renderTree()
    else if (state.view === 'detail') renderDetail()
    else renderQuiz()

    // 每次 innerHTML 变更后都要重新排版公式：
    // KaTeX 只能对**已在文档里**的 DOM 生效，而且整页重渲染会把上次的结果冲掉。
    // 放在这里统一处理，各 renderXxx 不必各自记得调用。
    if (window.AKMath) window.AKMath.renderMathIn(app)

    window.scrollTo(0, 0)
  }

  // ---------------------------------------------------------------------------
  // 数据加载
  // ---------------------------------------------------------------------------

  function loadTree() {
    state.loading = true
    state.error = ''
    render()

    // depth=0/children=0 表示不限深度、不限子节点数——一次拉全树。
    // 本项目 1900+ 节点、瘦身版只含骨架字段，实测约 100KB，移动端可接受。
    return api('GET', '/api/knowledge/outline?depth=0&children=0')
      .then(function (res) {
        state.loading = false
        state.total = (res && res.total_nodes) || 0
        state.roots = (res && res.roots) || []
        state.rows = flatten(state.roots, 0, [])
        render()
      })
      .catch(function (e) {
        state.loading = false
        state.error = e.message || '加载失败'
        render()
      })
  }

  function loadDetail(id) {
    state.view = 'detail'
    state.loading = true
    state.error = ''
    state.detail = null
    render()

    return Promise.all([
      api('GET', '/api/knowledge/' + encodeURIComponent(id)),
      api('GET', '/api/knowledge/' + encodeURIComponent(id) + '/path').catch(function () {
        return []
      }),
      api(
        'GET',
        '/api/knowledge/' + encodeURIComponent(id) + '/questions?mode=summary&limit=1&with_total=1',
      ).catch(function () {
        return null
      }),
    ])
      .then(function (res) {
        var detail = res[0] || {}
        detail.questionCount = res[2] && typeof res[2].total === 'number' ? res[2].total : 0
        state.detail = detail
        state.breadcrumb = (res[1] || []).map(function (p) {
          return { id: p.knowledge_id, title: p.title }
        })
        state.loading = false
        render()
      })
      .catch(function (e) {
        state.loading = false
        state.error = e.message || '加载失败'
        render()
      })
  }

  function loadQuiz(knowledgeId) {
    state.view = 'quiz'
    state.loading = true
    state.error = ''
    state.quizKnowledgeId = knowledgeId
    render()

    return api('GET', '/api/quiz/draw?knowledgeIds=' + encodeURIComponent(knowledgeId) + '&count=10')
      .then(function (list) {
        state.loading = false
        state.queue = (list || []).map(normalizeQuestion)
        state.qIndex = 0
        resetAnswer()
        render()
      })
      .catch(function (e) {
        state.loading = false
        state.error = e.message || '加载题目失败'
        render()
      })
  }

  /** 重置当前题的作答状态。 */
  function resetAnswer() {
    state.submitted = false
    state.submitting = false
    state.selected = []
    state.textAnswer = ''
    state.lastResult = null
    var q = state.queue[state.qIndex]
    if (q) {
      q.options.forEach(function (o) {
        o.picked = false
        o.isAnswer = false
      })
    }
  }

  // ---------------------------------------------------------------------------
  // 提交判分
  // ---------------------------------------------------------------------------

  function submitAnswer() {
    var q = state.queue[state.qIndex]
    if (!q || state.submitted || state.submitting) return

    var answer
    if (q.input === 'text') {
      answer = state.textAnswer.trim()
      if (!answer) return
    } else {
      if (!state.selected.length) return
      answer = state.selected.slice().sort().join('')
    }

    state.submitting = true
    render()

    api('POST', '/api/quiz/answer', { question_id: q.id, answer: answer })
      .then(function (r) {
        var correct = r && r.correct
        var answerKeys = parseAnswerKeys(q.input, (r && r.expected) || q.answer)

        // 标记选项：保留用户选择，同时标出正确答案
        q.options.forEach(function (o) {
          o.picked = state.selected.indexOf(o.key) >= 0
          o.isAnswer = answerKeys.indexOf(o.key) >= 0
        })

        state.submitted = true
        state.submitting = false
        state.lastResult = {
          correct: correct === null || correct === undefined ? null : !!correct,
          expected: displayAnswer(q, (r && r.expected) || q.answer),
          got: displayAnswer(q, (r && r.got) || answer),
          addedToWrongSet: !!(r && r.addedToWrongSet),
        }
        render()
      })
      .catch(function (e) {
        state.submitting = false
        state.error = e.message || '提交失败'
        render()
      })
  }

  // ---------------------------------------------------------------------------
  // 事件（事件委托：容器上的一个监听器处理所有点击）
  // ---------------------------------------------------------------------------

  app.addEventListener('click', function (ev) {
    var el = ev.target
    // 向上找带目标属性的元素（点到了子元素也能命中）
    while (el && el !== app) {
      if (el.dataset) {
        // 折叠/展开：用缓存的原始树本地重算可见行，不再发请求。
        // 三态：undefined = 按默认深度策略，true = 显式收起，false = 显式展开。
        if (el.dataset.toggle) {
          var tid = el.dataset.toggle
          var cur = state.collapsed[tid]
          if (cur === undefined) {
            // 当前是默认态 → 显式收起
            state.collapsed[tid] = true
          } else if (cur === true) {
            // 已收起 → 显式展开
            state.collapsed[tid] = false
          } else {
            // 已展开 → 回到默认态
            delete state.collapsed[tid]
          }
          state.rows = flatten(state.roots, 0, [])
          render()
          return
        }
        // 打开知识点
        if (el.dataset.open) {
          loadDetail(el.dataset.open)
          return
        }
        // 返回
        if (el.dataset.back) {
          if (state.view === 'quiz') {
            state.view = 'detail'
            render()
          } else {
            state.view = 'tree'
            render()
          }
          return
        }
        // 面包屑跳转
        if (el.dataset.crumb) {
          var idx = Number(el.dataset.crumb)
          var target = state.breadcrumb[idx]
          if (target && target.id) loadDetail(target.id)
          return
        }
        // 进入做题
        if (el.dataset.quiz) {
          if (state.detail && state.detail.knowledge) {
            loadQuiz(state.detail.knowledge.knowledge_id)
          }
          return
        }
        // 选选项
        if (el.dataset.pick) {
          if (state.submitted) return
          var key = el.dataset.pick
          var q = state.queue[state.qIndex]
          var cur = state.selected.slice()

          if (q.type === 'multiple') {
            var at = cur.indexOf(key)
            if (at >= 0) cur.splice(at, 1)
            else cur.push(key)
          } else {
            cur.length = 0
            cur.push(key)
          }

          state.selected = cur
          q.options.forEach(function (o) {
            o.picked = cur.indexOf(o.key) >= 0
          })
          render()
          return
        }
        // 提交
        if (el.dataset.submit) {
          submitAnswer()
          return
        }
        // 下一题
        if (el.dataset.next) {
          if (state.qIndex + 1 >= state.queue.length) {
            // 本轮结束：重开一轮
            loadQuiz(state.quizKnowledgeId)
          } else {
            state.qIndex++
            resetAnswer()
            render()
          }
          return
        }
      }
      el = el.parentElement
    }
  })

  // 简答输入（input 事件不会冒泡到 click，单独监听）
  app.addEventListener('input', function (ev) {
    if (ev.target && ev.target.id === 'answer-input') {
      state.textAnswer = ev.target.value
      // 只更新按钮可用态，不整页重渲染——否则输入框会失焦
      var btn = app.querySelector('[data-submit]')
      if (btn) {
        var ok = state.textAnswer.trim().length > 0
        btn.classList.toggle('disabled', !ok)
      }
    }
  })

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------

  loadTree()
})()
