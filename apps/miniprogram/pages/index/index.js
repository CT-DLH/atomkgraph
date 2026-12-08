const { api } = require('../../utils/api')

/** 把后端 outline 的嵌套结构拍平成「可折叠列表」用的行数组。 */
function flatten(nodes, depth, out, collapsed) {
  ;(nodes || []).forEach((n) => {
    const id = n.id
    const hasKids = (n.child_count || 0) > 0
    const isCollapsed = !!collapsed[id]
    out.push({
      id,
      title: n.title,
      depth,
      // 缩进用 padding-left 表达层级（小程序里没有选择器能做「第 N 层」）
      padLeft: 24 + depth * 32,
      hasKids,
      collapsed: isCollapsed,
      // 未展开且还有子节点时，显式告诉用户「下面还有多少」
      childCount: n.child_count || 0,
      isOrphan: !!n.is_orphan,
      tags: n.tags || [],
    })
    // 只有展开状态才递归子节点；折叠时整棵子树不出现在列表里
    if (hasKids && !isCollapsed && n.children && n.children.length) {
      flatten(n.children, depth + 1, out, collapsed)
    }
  })
  return out
}

Page({
  data: {
    loading: true,
    error: '',
    rows: [],
    /** 折叠状态：{ [id]: true } */
    collapsed: {},
    total: 0,
    backendOk: null,
  },

  onLoad() {
    this.load()
  },

  onShow() {
    // 从详情页返回时刷新：用户可能刚记录过阅读
    if (!this.data.loading) this.load(true)
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  /**
   * 拉树。`silent` = 不显示整页 loading（onShow 刷新时用，避免闪白）。
   */
  load(silent) {
    if (!silent) this.setData({ loading: true, error: '' })

    return api
      .outline({ depth: 0, children: 0 })
      .then((res) => {
        const roots = (res && res.roots) || []
        const rows = flatten(roots, 0, [], this.data.collapsed)
        this.setData({
          loading: false,
          error: '',
          rows,
          total: (res && res.total_nodes) || rows.length,
          backendOk: true,
        })
      })
      .catch((e) => {
        this.setData({
          loading: false,
          error: e.message || '加载失败',
          backendOk: false,
        })
      })
  },

  /** 展开/折叠某个节点。 */
  toggle(e) {
    const id = e.currentTarget.dataset.id
    const collapsed = Object.assign({}, this.data.collapsed)
    if (collapsed[id]) delete collapsed[id]
    else collapsed[id] = true
    // 折叠状态变了要重算整个列表（行的可见性由它决定）
    this.setData({ collapsed }, () => this.load(true))
  },

  /** 进入知识点详情。 */
  open(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: '/pages/detail/detail?id=' + encodeURIComponent(id) })
  },

  /** 重试（后端刚启动时用）。 */
  retry() {
    const app = getApp()
    app.checkBackend().then((ok) => {
      this.setData({ backendOk: ok })
      if (ok) this.load()
    })
  },
})
