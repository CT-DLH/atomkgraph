const { api } = require('../../utils/api')
const { markdownToNodes } = require('../../utils/markdown')

/** 题型 → 交互形态。 */
const TYPE_UI = {
  single: { label: '单选', input: 'choice' },
  multiple: { label: '多选', input: 'choice' },
  judge: { label: '判断', input: 'judge' },
  short: { label: '简答', input: 'text' },
}

/** 选项下标 → 字母（0→A）。 */
function letter(i) {
  return String.fromCharCode(65 + i)
}

/** 判断题的固定两个选项。值用 true/false，与后端 normalizeJudge 的规范形一致。 */
const JUDGE_OPTIONS = [
  { key: 'true', label: '✓', text: '正确' },
  { key: 'false', label: '✕', text: '错误' },
]

/**
 * 把后端题目对象转成页面渲染用的形状。
 *
 * 关键点：每个选项都带 `picked` / `isAnswer` 两个**布尔标志**，
 * 而不是让 WXML 去写 `selected.indexOf(key) >= 0`——
 * WXML 数据绑定不支持方法调用（`indexOf` 会被静默求值为假），
 * 那样写的结果是选中态和答案高亮全部不显示，且不报错、极难排查。
 * 所以一切判断都在 JS 里算好，WXML 只做属性访问。
 */
function normalizeQuestion(q) {
  const ui = TYPE_UI[q.type] || { label: '题目', input: 'text' }
  const input = ui.input

  let options
  if (input === 'judge') {
    options = JUDGE_OPTIONS.map((o) => ({
      key: o.key,
      label: o.label,
      text: o.text,
      textNodes: null, // 判断题选项是固定中文，无需 Markdown 渲染
      picked: false,
      isAnswer: false,
    }))
  } else if (input === 'choice') {
    options = (q.options || []).map((text, i) => ({
      key: letter(i),
      label: letter(i),
      text,
      textNodes: markdownToNodes(text),
      picked: false,
      isAnswer: false,
    }))
  } else {
    options = []
  }

  return {
    id: q.question_id,
    type: q.type,
    typeLabel: ui.label,
    input,
    contentNodes: markdownToNodes(q.content || ''),
    options,
    answer: q.answer || '',
    analysisNodes: markdownToNodes(q.analysis || ''),
    pitfallNodes: markdownToNodes(q.pitfall || ''),
    diagnosisNodes: markdownToNodes(q.diagnosis_hint || ''),
    difficulty: q.difficulty,
  }
}

/**
 * 把后端**规范化之后**的答案解析成要高亮的选项 key 数组。
 *
 * 后端 gradeAnswer 会先归一化再回传：
 *   - 多选 'ABC' → 'a,b,c'（小写、逗号分隔）
 *   - 判断 '对'/'√' → 'true'
 *   - 单选 'B' → 'b'
 * 只保留 A-Z 再逐字拆，'a,b,c' 与 'ABC' 两种形态都能拆成单个字母。
 */
function parseAnswerKeys(input, expectedRaw) {
  if (input === 'judge') {
    const norm = String(expectedRaw || '').trim().toLowerCase()
    // 识别不出来就一个都不亮——宁可不标，不可标错
    if (norm === 'true') return ['true']
    if (norm === 'false') return ['false']
    return []
  }
  return String(expectedRaw || '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .split('')
    .filter((c, idx, arr) => arr.indexOf(c) === idx)
}

/**
 * 把后端归一化后的答案转成**给人看**的形态。
 *
 * 后端 normalizeText 会把答案转小写（'B' → 'b'）、多选题归成 'a,b,c'。
 * 直接显示会与页面上的选项标签（大写 A/B/C）对不上，用户看不懂
 * 「正确答案 c」指的是哪个选项。这里还原成大写字母 + 顿号分隔。
 * 判断题的 true/false 还原成「正确/错误」；简答原文照显（不动用户算式）。
 */
function displayAnswer(input, raw) {
  const s = String(raw == null ? '' : raw)
  if (input === 'judge') {
    const n = s.trim().toLowerCase()
    if (n === 'true') return '正确'
    if (n === 'false') return '错误'
    return s
  }
  if (input === 'choice') {
    const letters = s
      .toUpperCase()
      .replace(/[^A-Z]/g, '')
      .split('')
      .filter((c, i, arr) => arr.indexOf(c) === i)
    return letters.length ? letters.join('、') : s
  }
  return s
}

Page({
  data: {
    knowledgeId: '',
    loading: true,
    error: '',
    /** 本轮题目队列 */
    queue: [],
    index: 0,
    current: null,
    total: 0,

    // ---- 作答状态 ----
    selected: [], // 已选选项 key
    /** 当前题的选项（含 picked / isAnswer 布尔标志，WXML 直接读） */
    options: [],
    textAnswer: '', // 简答/计算
    submitted: false, // 是否已交卷（决定是否展示答案与解析）
    submitting: false,
    /** 当前作答是否可提交（WXML 不能调用方法，由 JS 维护） */
    canSubmit: false,
    /** 是否选择题型（choice/judge）——WXML 据此决定显示选项还是输入框 */
    isChoice: false,

    // ---- 判分结果 ----
    result: null, // { autoGradable, correct, expected, got }
    isCorrect: false,
    resultText: '',
    addedToWrongSet: false,

    /** 每题计时起点（内部字段，不走 setData） */
    _qStart: 0,
  },

  onLoad(query) {
    const knowledgeId = decodeURIComponent(query.knowledgeId || '')
    if (!knowledgeId) {
      this.setData({ loading: false, error: '缺少知识点 ID' })
      return
    }
    this.setData({ knowledgeId })
    this.loadQueue()
  },

  /** 抽题：一次抽 10 道，本地排队做。 */
  loadQueue() {
    this.setData({ loading: true, error: '' })
    api
      .drawQuestions([this.data.knowledgeId], 10)
      .then((list) => {
        const queue = (list || []).map(normalizeQuestion)
        if (queue.length === 0) {
          this.setData({ loading: false, queue: [], current: null, total: 0 })
          return
        }
        this.setData({ loading: false, queue, total: queue.length }, () => this.gotoIndex(0))
      })
      .catch((e) => {
        this.setData({ loading: false, error: e.message || '加载题目失败' })
      })
  },

  /** 切到第 i 题，重置作答状态。 */
  gotoIndex(i) {
    const q = this.data.queue[i]
    if (!q) return
    // 重置每题自己的选项标志
    q.options.forEach((o) => {
      o.picked = false
      o.isAnswer = false
    })
    this.setData(
      {
        index: i,
        current: q,
        options: q.options,
        selected: [],
        textAnswer: '',
        submitted: false,
        submitting: false,
        canSubmit: false,
        isChoice: q.input === 'choice' || q.input === 'judge',
        result: null,
        isCorrect: false,
        resultText: '',
        addedToWrongSet: false,
      },
      () => {
        this.data._qStart = Date.now()
      },
    )
  },

  /**
   * 点选项：单选/判断替换，多选切换。
   * 同时刷新每个选项的 `picked` 布尔标志（WXML 只认属性，不认 indexOf）。
   */
  pickOption(e) {
    if (this.data.submitted) return
    const key = e.currentTarget.dataset.key
    const cur = this.data.selected.slice()

    if (this.data.current.type === 'multiple') {
      const at = cur.indexOf(key)
      if (at >= 0) cur.splice(at, 1)
      else cur.push(key)
    } else {
      cur.length = 0
      cur.push(key)
    }

    const options = this.data.current.options.map((o) =>
      Object.assign({}, o, { picked: cur.indexOf(o.key) >= 0 }),
    )
    const current = Object.assign({}, this.data.current, { options })

    this.setData({
      selected: cur,
      options,
      current,
      canSubmit: cur.length > 0,
    })
  },

  // ---- 简答作答 ----
  onTextInput(e) {
    const v = e.detail.value
    this.setData({ textAnswer: v, canSubmit: v.trim().length > 0 })
  },

  /** 当前作答内容能否交卷（submit 的兜底判断）。 */
  canSubmitNow() {
    if (this.data.submitted || this.data.submitting) return false
    if (this.data.current.input === 'text') return this.data.textAnswer.trim().length > 0
    return this.data.selected.length > 0
  },

  /** 交卷批改。 */
  submit() {
    if (!this.canSubmitNow()) return
    const q = this.data.current

    const answer =
      q.input === 'text'
        ? this.data.textAnswer.trim()
        : // 多选题按字母顺序拼接（后端做集合归一，顺序不影响判分）
          this.data.selected.slice().sort().join('')

    const durationSec = Math.max(1, Math.round((Date.now() - this.data._qStart) / 1000))
    this.setData({ submitting: true })

    api
      .answer(q.id, answer, durationSec)
      .then((r) => {
        const correct = r && r.correct
        const autoGradable = !!(r && r.autoGradable)

        let resultText
        if (!autoGradable) resultText = '已提交，此题需人工判分'
        else if (correct) resultText = '回答正确'
        else resultText = '回答错误'

        const expectedRaw = (r && r.expected) || q.answer
        const answerKeys = parseAnswerKeys(q.input, expectedRaw)

        // 交卷后：把正确选项的 isAnswer 置真，同时保留用户的选择高亮
        const options = q.options.map((o) =>
          Object.assign({}, o, {
            picked: this.data.selected.indexOf(o.key) >= 0,
            isAnswer: answerKeys.indexOf(o.key) >= 0,
          }),
        )
        const current = Object.assign({}, q, { options })

        this.setData({
          submitting: false,
          submitted: true,
          options,
          current,
          result: {
            autoGradable,
            correct: correct === null || correct === undefined ? null : !!correct,
            expected: displayAnswer(q.input, expectedRaw),
            got: displayAnswer(q.input, (r && r.got) || answer),
          },
          isCorrect: correct === true,
          resultText,
          addedToWrongSet: !!(r && r.addedToWrongSet),
        })
      })
      .catch((e) => {
        this.setData({ submitting: false })
        wx.showToast({ title: e.message || '提交失败', icon: 'none', duration: 2500 })
      })
  },

  /** 下一题；已是最后一题则提示完成。 */
  next() {
    const nextIdx = this.data.index + 1
    if (nextIdx >= this.data.total) {
      wx.showModal({
        title: '本轮完成',
        content: '已完成全部 ' + this.data.total + ' 道题。',
        confirmText: '再练一轮',
        cancelText: '返回',
        success: (res) => {
          if (res.confirm) this.loadQueue()
          else wx.navigateBack()
        },
      })
      return
    }
    this.gotoIndex(nextIdx)
  },

  retry() {
    this.loadQueue()
  },
})

// 供离线单测引用（小程序运行时不会用到这个导出）
module.exports = { parseAnswerKeys, normalizeQuestion }
