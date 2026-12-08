const { api } = require('./utils/api')

App({
  globalData: {
    /** 后端是否可达（首页据此给「未启动」提示）。null = 尚未检测 */
    backendOk: null,
  },

  onLaunch() {
    // 启动即探一次后端：手机端最常见的困惑是「打开就白屏」，
    // 提前判出来能在首页直接把原因说清楚（后端没启动 / 不在同一网络）。
    this.checkBackend()
  },

  /** 探测后端可达性，返回是否可用。 */
  checkBackend() {
    return api
      .health()
      .then((r) => {
        this.globalData.backendOk = !!(r && r.ok)
        return this.globalData.backendOk
      })
      .catch(() => {
        this.globalData.backendOk = false
        return false
      })
  },
})
