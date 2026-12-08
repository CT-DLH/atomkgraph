/**
 * 全局配置。
 *
 * 换后端只改这一处：
 * - 开发者工具 / 同机调试：http://127.0.0.1:3939
 * - 手机真机预览：改成电脑的局域网 IP，如 http://192.168.1.10:3939
 *   （手机与电脑需在同一 Wi-Fi，且电脑防火墙放行 3939）
 * - 上线：必须是已备案的 HTTPS 域名，并在小程序后台「开发设置」里配好
 *   request 合法域名；同时把 project.config.json 的 urlCheck 改回 true。
 */
const BASE_URL = 'http://127.0.0.1:3939'

/** 请求超时（毫秒）。列表/详情接口正常在 100ms 内，留足余量给冷启动。 */
const TIMEOUT = 15000

module.exports = {
  BASE_URL,
  TIMEOUT,
}
