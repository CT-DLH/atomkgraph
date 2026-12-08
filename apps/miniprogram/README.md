# AtomKGraph 微信小程序（阅读 + 做题）

手机端使用：浏览知识点树、阅读正文、做配套练习、看判分与解析。
后端复用现有 `apps/server`（同一套 HTTP API），无独立服务。

## 功能范围（精简版）

- 知识点树浏览（可折叠，显示子节点数）
- 知识点详情阅读（Markdown 渲染：标题/加粗/列表/代码/引用/公式原文）
- 配套做题：单选 / 多选 / 判断 / 简答，交卷即时判分
- 判分后展示正确答案、解析、易错点；答错自动进错题集（后端记录）

## 快速开始

### 1. 启动后端

```bash
# 仓库根目录
pnpm dev:server
# 或
node node_modules/tsx/dist/cli.mjs apps/server/src/index.ts
```

确认 `http://127.0.0.1:3939/api/health` 返回 `{"ok":true}`。

### 2. 用微信开发者工具打开

1. 打开微信开发者工具 → 导入项目
2. 目录选择 **`apps/miniprogram`**（不是仓库根目录）
3. AppID 选「测试号」即可
4. **必做**：右上角「详情」→「本地设置」→ 勾选
   **「不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书」**

> 这一步不能省。开发期后端是 `http://127.0.0.1`，不是合法域名，
> 不勾选会直接报「不在以下 request 合法域名列表中」。

### 3. 手机真机预览

手机不能访问电脑的 `127.0.0.1`，必须改成局域网 IP：

1. 电脑上查 IP：`ipconfig` → 找「IPv4 地址」，如 `192.168.1.10`
2. 改 `apps/miniprogram/config.js`：

   ```js
   const BASE_URL = 'http://192.168.1.10:3939'
   ```

3. 确保手机与电脑连**同一个 Wi-Fi**
4. 电脑防火墙放行 3939 端口（首次可能弹窗，选「允许」）
5. 开发者工具点「预览」，手机扫码

## 目录结构

```
apps/miniprogram/
├── app.js / app.json / app.wxss   全局入口、路由、样式
├── config.js                      后端地址（换环境只改这里）
├── project.config.json            开发者工具项目配置
├── utils/
│   ├── api.js                     后端接口封装（wx.request）
│   └── markdown.js                Markdown → rich-text 节点树
└── pages/
    ├── index/                     知识点树
    ├── detail/                    知识点详情阅读
    └── quiz/                      做题与判分
```

## 关于 Markdown 与公式

小程序没有 DOM，不能用 `marked` 输出的 HTML（它依赖 class 做排版，而
`rich-text` 只认内联 `style`）。所以 `utils/markdown.js` 直接把 Markdown
转成**带内联样式的节点树**。

**公式（LaTeX）当前不排版**，原样保留并加高亮样式，保证 `∫`、`∑`、矩阵括号
这些字符本身可读。真要渲染成数学排版，需要接服务端把公式转成图片——属于后续增强。

## 需要登录/鉴权吗

当前后端没有鉴权，小程序直接调接口即可。

## 已验证的部分

小程序端逻辑不依赖开发者工具也能验证（`scripts/` 下两个脚本，共 71 项断言）：

```bash
# 1. Markdown 渲染 + 真实后端全链路（树 → 详情 → 抽题 → 判分），46 项
node node_modules/tsx/dist/cli.mjs scripts/verify-miniprogram.ts

# 2. 答案高亮与选项标志逻辑（直接引用 quiz.js 的真实实现），25 项
node node_modules/tsx/dist/cli.mjs scripts/verify-miniprogram-answerkeys.ts
```

第 1 个脚本需要后端已启动；它会用**库里真实的正文和题目**跑一遍，
所以能踩到真实 Markdown 的边界（实测 1964 字符正文 → 35 个节点，结构合法）。

## 两个容易踩的坑（已在代码里规避）

**1. WXML 数据绑定不支持方法调用**

```html
<!-- 错：indexOf 会被静默求值为假，选中态永远不显示，且不报错 -->
<view class="{{selected.indexOf(item.key) >= 0 ? 'picked' : ''}}">

<!-- 对：在 JS 里算好布尔标志 -->
<view class="{{item.picked ? 'picked' : ''}}">
```

**2. 后端回传的答案是「规范化之后」的**

判分响应的 `expected` 不是原始答案：多选 `ABC` → `a,b,c`，判断 `对` → `true`。
所以不能拿它直接和选项字母比，`quiz.js` 里统一转大写只留 A-Z 再逐字拆。

## 后续可增强

- 公式排版：当前 LaTeX 原样显示不排版，需接服务端渲染成图片
- 错题集 / 待复习页面（后端接口 `GET /api/quiz/wrong-set`、`GET /api/review/due` 已就绪）
- 全文搜索（`GET /api/knowledge/outline?filter=` 已支持标题过滤）

## 上线前要改的

1. 后端部署到 HTTPS 域名（小程序强制要求 HTTPS）
2. `config.js` 改成该域名
3. 小程序后台「开发设置」→「服务器域名」配置 request 合法域名
4. `project.config.json` 的 `urlCheck` 改回 `true`
