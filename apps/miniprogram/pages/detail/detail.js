const { api } = require('../../utils/api')
const { markdownToNodes, injectLatex } = require('../../utils/markdown')

/** 兼容后端返回的知识形态枚举 → 中文标签。 */
const TYPE_LABEL = {
  mechanism: '机制',
  derivation: '推导',
  fact: '事实',
  argument: '论述',
  skill: '技能',
}

Page({
  data: {
    id: '',
    loading: true,
    error: '',
    title: '',
    nodes: [], // rich-text 节点树
    breadcrumb: [],
    tags: [],
    typeLabel: '',
    childCount: 0,
    /** 子知识点列表（可点进去） */
    children: [],
    questionCount: 0,
    /** 阅读计时起点：onShow 记、onHide/onUnload 上报，用于 SM-2 的停留时长 */
    _readStart: 0,
  },

  onLoad(query) {
    const id = decodeURIComponent(query.id || '')
    if (!id) {
      this.setData({ loading: false, error: '缺少知识点 ID' })
      return
    }
    this.setData({ id })
    this.load()
  },

  onShow() {
    // 从做题页回来时，不重复拉详情（只重新计时）
    this.data._readStart = Date.now()
  },

  onHide() {
    this.reportRead()
  },

  onUnload() {
    this.reportRead()
  },

  /** 上报停留时长（后端有 1 小时冷却，重复上报不会刷高计数）。 */
  reportRead() {
    const start = this.data._readStart
    if (!start || !this.data.id) return
    const sec = Math.round((Date.now() - start) / 1000)
    this.data._readStart = 0
    // 太短（<3 秒）多半是误触或快速返回，不计入
    if (sec < 3) return
    api.recordRead(this.data.id, sec).catch(() => {
      /* 阅读计时是附属统计，失败不影响阅读 */
    })
  },

  load() {
    const id = this.data.id
    this.setData({ loading: true, error: '' })

    // 详情与面包屑并发拉；面包屑失败不该挡住正文
    Promise.all([
      api.knowledgeDetail(id),
      api.knowledgePath(id).catch(() => []),
      api.knowledgeQuestions(id, { mode: 'summary', limit: 1 }).catch(() => null),
    ])
      .then((res) => {
        const detail = res[0] || {}
        const k = detail.knowledge || {}
        const path = res[1] || []
        const qres = res[2]

        const questionCount = qres && typeof qres.total === 'number' ? qres.total : 0

        this.setData({
          loading: false,
          error: '',
          title: k.title || '',
          breadcrumb: (path || []).map((p) => p.title || ''),
          tags: (detail.tags || []).map((t) => t.name).filter(Boolean),
          typeLabel: TYPE_LABEL[k.knowledge_type] || '',
          // 子知识点要能点进去：只给数量不给入口，用户想往下看就只剩「返回树里翻」
          // 这一条路，而树有 1900+ 行，实际等于走不通。
          children: (detail.children || []).map((c) => ({
            id: c.knowledge_id,
            title: c.title,
          })),
          questionCount,
        })

        // 正文本地渲染公式（同步，无网络请求），失败不阻塞页面：
        // 公式渲染器缺失时正文照样能看。
        this.renderContent(k.content || '')

        wx.setNavigationBarTitle({ title: k.title || '知识点' })
      })
      .catch((e) => {
        this.setData({ loading: false, error: e.message || '加载失败' })
      })
  },

  /**
   * 把正文渲染成 rich-text 节点树。
   *
   * 公式在小程序里**本地**用 KaTeX 排好（@rojer/katex-mini），
   * 不经过服务端、不发网络请求，所以整个渲染是同步的，页面一次 setData 即可。
   *
   * 为什么不用服务端把公式排成图片：公式会变成不可选的图，还要处理
   * 图片尺寸与 deviceScaleFactor 换算、相对 URL 在 rich-text 里被当包内文件等坑。
   * 本地渲染的公式是文本，可选中复制，任意 DPI 下都锐利。
   *
   * 失败降级：渲染器缺失或单个公式解析失败时，injectLatex 会把该公式
   * 退回 $...$ 原文，正文内容依然完整可读，不会因为一次渲染失败整篇空掉。
   */
  renderContent(content) {
    const nodes = this.stripDuplicateTitle(markdownToNodes(content))
    this.setData({ nodes: injectLatex(nodes) })
  },

  /**
   * 去掉正文开头与页面标题重复的那一行 h1。
   *
   * 知识点正文普遍以 `# 标题` 起头，而详情页卡片顶部已经印了同一个标题，
   * 不去掉就会连着看到两遍同一个大标题（截图里非常明显）。
   * 只在「第一个节点是 h1 且文字与标题完全相同」时才删，其它情况一律不动。
   */
  stripDuplicateTitle(nodes) {
    if (!Array.isArray(nodes) || nodes.length === 0) return nodes
    const first = nodes[0]
    const title = String(this.data.title || '').trim()
    if (!title) return nodes
    if (first && first.h === 1 && String(first.text || '').trim() === title) {
      return nodes.slice(1)
    }
    return nodes
  },

  /** 去做题：带上本知识点 id，做题页据此取题。 */
  goQuiz() {
    wx.navigateTo({
      url: '/pages/quiz/quiz?knowledgeId=' + encodeURIComponent(this.data.id),
    })
  },

  /** 点子知识点 → 进它的详情（用 navigateTo 保留返回栈，可以逐级返回）。 */
  openChild(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({
      url: '/pages/detail/detail?id=' + encodeURIComponent(id),
    })
  },

  /** 点面包屑某一层 → 跳到那个上级知识点。 */
  openCrumb(e) {
    const idx = e.currentTarget.dataset.index
    const path = this.data.breadcrumb
    // 最后一项是自身，点了没意义
    if (idx >= path.length - 1) return
    // 面包屑只带了标题，需要拿 id——重新请求一次 path 取 id
    api
      .knowledgePath(this.data.id)
      .then((p) => {
        const target = (p || [])[idx]
        if (target && target.knowledge_id) {
          wx.redirectTo({
            url: '/pages/detail/detail?id=' + encodeURIComponent(target.knowledge_id),
          })
        }
      })
      .catch(() => undefined)
  },

  retry() {
    this.load()
  },
})
