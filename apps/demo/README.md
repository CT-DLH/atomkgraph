# 手机端 demo（浏览器直接打开）

无需微信开发者工具、无需构建、无需安装任何依赖。启动后端后直接访问：

**http://127.0.0.1:3939/demo/**

手机上访问时把 `127.0.0.1` 换成电脑的局域网 IP（如 `http://192.168.1.10:3939/demo/`），
手机与电脑连同一个 Wi-Fi 即可。

## 为什么先做这个 demo

微信小程序需要安装开发者工具、配置 AppID、勾选「不校验合法域名」，上手成本高。
这个 demo 用同一套后端接口、**同一份 Markdown 解析器**，在浏览器里就能把
「阅读 + 做题」的完整体验跑通，用来确认交互和呈现是否符合预期。

## 与微信小程序的关系

两者**共用同一个 Markdown 解析器**：

```
apps/miniprogram/utils/markdown.js   ← 唯一实现
        │
        ├─→ 小程序：markdownToNodes() → <rich-text nodes>
        └─→ demo  ：markdownToNodes() → nodesToHtml() → innerHTML
```

demo 里 `<script src="/demo/miniprogram/markdown.js">` 加载的就是那个文件
（server 从 `apps/miniprogram/utils/markdown.js` 直接托管），所以：

- 改一处，两端同时生效，不会分叉
- demo 里看到的效果 = 小程序里会看到的效果
- 有验证脚本逐字节比对托管内容与磁盘文件（`verify-demo.ts` 第 7 组）

## 功能

| 页面 | 说明 |
|---|---|
| 知识点树 | 折叠展开、显示子节点数、孤立点标记 |
| 知识点详情 | 面包屑跳转、Markdown 正文、标签、做练习入口 |
| 做题 | 单选/多选/判断/简答，即时判分，展示答案、解析、易错点 |

判分规则与网页端一致：
- 单选/多选/判断 → 自动判分
- 简答/计算 → **不自动判分**，显示「已提交，此题需人工判分」
- 答错自动进错题集

## 实现要点

无框架、无构建，三个文件：

```
apps/demo/
├── index.html   结构
├── style.css    手机优先样式（375px 基准，桌面打开时居中限宽 640px）
└── app.js       状态 + 渲染 + 事件委托
```

- **事件委托**：容器上一个 click 监听器处理所有交互，靠 `data-*` 属性分派。
  列表几百行时也不会绑几百个监听器。
- **折叠不重复请求**：原始树缓存在 `state.roots`，折叠/展开本地重算可见行。
- **输入不失焦**：简答输入只更新按钮可用态，不整页重渲染。
- **XSS 防护**：所有来自库的文本都经 `esc()`，`nodesToHtml` 内部也转义，
  正文里写 `<script>` 只会显示成文字。

## 验证

```bash
# 后端需已在 3939 运行
node node_modules/tsx/dist/cli.mjs scripts/verify-demo.ts   # 37 项断言
node node_modules/tsx/dist/cli.mjs scripts/shot-demo.ts     # 真实浏览器渲染 + 截图
```

- `verify-demo.ts` — 页面可访问、真实正文渲染合法、XSS 转义、完整流程
  （树 → 详情 → 抽题 → 判分）、选择题专项、答案展示格式、解析器同源逐字节比对。
- `shot-demo.ts` — 用 puppeteer 以 iPhone 12 尺寸真渲染，截图存 `.cache/shots/`，
  同时收集页面的 JS 错误与资源加载失败。这补的是「接口全对但页面白屏」这类
  自动化断言抓不到的问题。

截图：

| 文件 | 内容 |
|---|---|
| `demo-1-tree.png` | 知识点树（默认展开 2 层） |
| `demo-2-detail.png` | 详情页正文 + 子知识点列表 |
| `demo-3-quiz.png` | 做题页面 |
| `demo-4-graded.png` | 判分后（正确答案标绿、解析） |

## 过程中发现并修掉的问题

1. **树默认全展开**：1900+ 节点全铺开是 1925 行，手机上要滑几十屏。
   改成默认只展开 2 层，收起的分支显示「N 个子节点」。
2. **详情页没有子知识点入口**：只显示「含 8 个子知识点」却不给入口，
   用户想往下看只能返回树里翻 1900 行。已加可点击的子知识点列表。
3. **答案解析显示成小写**：后端 `normalizeText` 把 `B` 归一成 `b`，
   页面直接显示 `正确答案 c`，与选项标签 `C` 对不上号。已加 `displayAnswer`
   还原成大写字母（多选显示为 `A、B、D`），判断题还原成「正确/错误」。

## 下一步

demo 验证通过后，同样的逻辑迁到微信小程序（`apps/miniprogram/`，已完成，
复用同一份 `markdown.js`）。两端差异只在渲染层：

| | demo | 小程序 |
|---|---|---|
| 渲染 | `innerHTML` | `<rich-text nodes>` |
| 请求 | `fetch` | `wx.request` |
| 状态 | 手工 setState | `setData` |

需要增强公式排版时，两端都要改成「服务端把 LaTeX 渲染成图片」，
属于共同改造，不会各写一套。
