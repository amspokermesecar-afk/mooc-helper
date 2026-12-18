# MOOC 学习助手（课程作业演示版）

一个零构建的 Chrome Manifest V3 扩展（`minimum_chrome_version: 102`），在「中国大学 MOOC」（`icourse163.org`）课程页上完成全流程学习辅助：

1. **视频接管**：自动播放、按设置静音与调倍速、检测卡顿与换节复用 `<video>`、播完后推进下一节
2. **课件翻阅**：支持 Canvas / `<img>` / `<svg>` PDF 课件逐页翻阅与跨页跳转检测，末页加载完成后再切换
3. **题目作答**：自动识别单选（含判断题）、多选、填空、富文本简答与纯图片题，调用 DeepSeek 或 OpenAI 兼容接口作答并校验填值与提交
4. **讨论回复**：识别讨论区图文主题，生成学生口吻回复并填入 Quill 编辑器，按设置自动发表或保留草稿
5. **目录推进**：优先按 `.current` 高亮与 URL `cid`/`id` 匹配，走到当前节末尾后通过结构化章/节下拉切换，直至目录终点自动停下
6. **多帧协作与断点续跑**：基于后台 service worker 维护标签页运行状态与多 iframe 心跳，支持整页刷新续跑与切后台保活

> 这是课程作业演示项目，用来展示浏览器扩展 + 大模型 API 的完整链路。请只在自己的测试账号上用，不要拿它提交真实考核。

## 目录结构

```
mooc-helper/
├── manifest.json               # MV3 清单：最小化权限、图标、脚本加载顺序
├── background.js               # Service Worker：鉴权路由、设置脱敏广播、AI 代理、多帧总线
├── shared/
│   └── config.js               # 单一事实来源：默认配置、边界裁剪、URL/模型校验与脱敏
├── icons/                      # 扩展图标（16 / 32 / 48 / 128 PNG）
├── content/
│   ├── probe-core.js           # 纯 DOM 探测逻辑（题型、题干、图片预算、视频、课件、7 项控件）
│   ├── panel-ui.js             # Shadow DOM 悬浮面板（可拖拽、位置记忆、增量时间戳日志、诊断栏）
│   ├── quiz-engine.js          # 作答引擎（选择/填空/公式富文本、提交确认、讨论区防重）
│   └── content.js              # 页面主编排器（SPA 切节重置、视频/课件/目录推进、多帧心跳）
├── popup/                      # 工具栏弹窗：启停控制、状态轮询、缺 Key 横幅、刷新课程页
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
├── options/                    # 设置页：接口配置、测试连接、全帧 7 选择器探测、导入/导出/重置
│   ├── options.html
│   ├── options.css
│   └── options.js
├── scripts/
│   └── run-tests.mjs           # 统一测试运行器（语法 + 清单 + Node 单测 + Headless Chrome 夹具）
├── package.json                # npm test / lint:syntax / test:unit / test:browser（零外部依赖）
├── .gitignore
└── test/
    ├── config.test.cjs         # shared/config.js 单元测试
    ├── background.test.cjs     # background.js 安全、鉴权、重试、图片代拉与总线单测
    ├── options.test.cjs        # options.js 表单校验、权限、同步、导入导出与探测单测
    ├── popup.test.cjs          # popup.js 轮询、点击锁、错误保持与异常兜底单测
    ├── quiz-helpers.test.cjs   # quiz-engine.js / probe-core.js 纯函数单测
    ├── mock.html               # probe-core.js 纯 DOM 回归夹具
    ├── harness.html            # content.js 端到端回归夹具（25 种运行模式 + 未知模式守卫）
    ├── frames.html             # 多 frame 后台总线协作夹具
    ├── slides.html             # PDF 课件逐页翻阅夹具（7 种运行模式）
    └── px.png                  # 夹具本地占位图
```

## 安装

1. 打开 Chrome（102 及以上版本），地址栏输入 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，直接选中 `mooc-helper` 根目录即可（无需构建）
4. 扩展列表里出现「MOOC 学习助手」即安装成功

改完代码后回到这个页面点一下扩展卡片上的刷新图标即可重新加载。

## 配置 DeepSeek / 兼容接口

1. 点扩展图标 → 「设置」
2. 填 API Key（到 https://platform.deepseek.com/api_keys 创建；输入框右侧支持切换明文显示/隐藏）
3. 官方接口保持 Base URL 为 `https://api.deepseek.com`；也可填写自定义 OpenAI 兼容端点（支持 HTTPS、本机 `http://localhost` / `127.0.0.1` 及局域网 HTTP 代理，非本机明文 HTTP 会显示非阻塞安全提示）
4. 点「测试连接」，扩展会直接用当前表单参数发起单次短超时（≤20 秒）测试题校验，通过后提示 `连接正常，测试题回答正确（B. 2）`
5. 点「保存设置」应用。设置页有未保存修改时会显示提示标记并在关闭前提醒；自定义域按需通过 `optional_host_permissions` 申请权限，切换或改回官方域时自动撤销旧域权限

API Key 仅存在本机 `chrome.storage.local` 中；`background.js` 在启动时调用 `storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })` 限制访问，向内容脚本分发与广播设置时一律先经 `redactSettings()` 脱敏（只暴露 `hasApiKey` 布尔值）。

## 使用

1. 打开已经选课的课程学习页（`https://*.icourse163.org/*`），进入任意一节
2. 点扩展图标 →「开始」（未配置 API Key 时弹窗顶部会显示非阻塞提示横幅，仍可纯刷视频/课件；页面未注入脚本时显示「刷新课程页」按钮），或直接点页面右下角悬浮面板的「开始」
3. 悬浮面板支持拖拽头部移动位置（自动记忆且钳制在视口内，双击头部复位）、折叠/展开、增量展示带 `[HH:MM:SS]` 时间戳的日志与 `[子帧]` 日志、固定显示失败诊断栏 `#diag`，顶部「诊断」按钮可一键复制当前诊断快照

启动后按当前单元内容自动流转：

- **视频**：自动播放、设倍速、按设置静音；遇到随堂弹题时先作答提交并自动点「继续播放」；播完进入下一节
- **题目**：识别题型、问 AI、自动作答与读回校验、按设置自动提交并处理二次确认弹窗，然后进入下一节
- **课件**：开启「自动进入下一节」时，从阅读器当前页逐页翻阅。确认页码推进且页面渲染完成后再继续，末页加载完成后进入下一节
- **讨论页**：按自动作答和自动发表设置处理
- **结束条件**：走到目录末尾自动停止，面板显示「目录已到最后一章最后一节，全部刷完」

### 运行开关（设置页）

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| 自动播放视频 | 开 | 找到视频就调 `play()`，有声自动播放被拦时自动尝试静音兜底 |
| 播放时静音 | 开 | 避免多标签页同时出声，设置热更新时同步生效 |
| 切到后台时保持运行 | 开 | 挂一段 20kHz 近乎无声的振荡器，避免后台标签页定时器被 Chrome 限流 |
| 自动进入下一节 | 开 | 当前单元全部完成后自动进入下一节/下一章 |
| 自动识别题目并作答 | 开 | 找到题目就调用模型并填回页面 |
| 答完后自动点提交 | 开 | 扩展填完且本页全部可识别题块均已完整作答时自动提交；关闭后等待手动提交 |
| 自动发表讨论区回复 | 开 | 讨论题生成回答后自动发帖；关闭后仅填入草稿并停下等待人工确认 |

### 接口与运行参数

- **模型**：官方默认 `deepseek-flash`（支持图片输入），可选 `deepseek-v4-pro`（纯文本推理）或自定义模型名；官方旧名 `deepseek-chat` / `deepseek-reasoner` 仅在 `https://api.deepseek.com` 下自动映射到新模型，自定义兼容端点原样保留
- **temperature**：0~2，默认 `0.2`
- **题目图片清晰度（`imageDetail`）**：默认 `high`（保障公式/电路图识别精度），可选 `auto` / `low`
- **播放倍速**：0.5~16，默认 `2`
- **轮询间隔**：800~10000 ms，默认 `2000`
- **请求超时**：10~300 秒，默认 `60` 秒（视觉请求自动放宽至 90 秒起步）
- **最多尝试次数（`maxRetries`）**：1~5 次（含首次请求），默认 `3` 次；401/402/403/404 等致命错误会直接中止，不空耗重试

设置页底部还提供 **导出配置**（自动剔除 `apiKey` 防泄露）、**导入配置**（缺省 `apiKey` 时保留当前表单中的密钥）与 **恢复默认**，并支持多设置页之间通过 `chrome.storage.onChanged` 自动同步（无未保存修改时自动刷新，有未保存修改时提示冲突而不覆盖）。

## 支持的题型

| 题型 | 内部类型 | 识别依据 | AI 返回 | 页面操作 |
| --- | --- | --- | --- | --- |
| 单选 / 判断 | `single` | radio（≥2）或 `m-Choice` / `m-TrueFalse` | `{"answer":[0]}` | 点中对应选项（兼容可见 `<label>` 回退） |
| 多选 | `multi` | checkbox（≥2）或 `m-MultiChoice` | `{"answer":[0,2]}` | 逐个点中并校验目标集合全部勾选 |
| 填空 | `fill` | text/number 输入框、多 `<textarea>` 或 `m-FillBlank` | `{"answers":["1R5=1.5Ω"]}` | 按顺序填入并读回校验 |
| 简答 | `essay` | 可编辑富文本、单 `<textarea>` 或 `m-ShortAnswer` | `{"answer":"..."}` | 填入富文本（支持上下标公式）或文本框 |
| 讨论 | `discuss` | `.j-unitct` 且存在可见 `.j-replyBtn` 或 `.j-edit-btn` | `{"answer":"..."}` | 填入 Quill 编辑器并按设置发表 |

识别顺序为「先看 DOM 控件，再看类名关键字」：单个杂项复选框（如「标记本题」）不会劫持单选题型；多 `<textarea>` 或带 `.m-FillBlank` 类名的题目归为 `fill`，避免被误判为单空简答。

### 作业页的主观题（富文本答题框）

作业页的答题区常是 Quill 的可编辑 `contenteditable`，同时页面只读题干也可能挂着 `.ql-editor` 类名、工具栏里还藏着 0×0 的 `<input>`。核心处理如下：

1. **精确识别编辑区**：`collectRichText()` 仅收集可见且可编辑的 `[contenteditable="true" i]` / `[contenteditable=""]` / `[contenteditable="plaintext-only" i]`（不再无条件匹配只读 `.ql-editor`），`detectType()` 优先于纯文本框判定为 `essay`
2. **过滤隐藏控件与噪声**：`collectInputs()` 仅收集可见文字控件；`stemClone()` 只按可见可编辑编辑器向后切片，保留只读 `.ql-container` 题干并摘除工具栏/附件说明；若极端布局导致常规切片为空，自动启用 `minimalStemClone()` 兜底
3. **公式排版与三层填值**：`fillRichText()` 优先经 `formatRichAnswer()` 将数学上下标转为 HTML 并走 `execCommand('insertHTML')`（同时保留 `var_1` / `utf_8` 等代码标识符不被误转成下标）；若编辑器未保留排版则退回 `execCommand('insertText')`，最后兜底写 DOM 并派发 `InputEvent` / `change` / `blur`，校验前经 `cleanText()` 剥离 `\p{Cf}` 零宽字符
4. **防复述与拒答保护**：`isStemEcho()` 增加了 `minLen / maxLen >= 0.75` 长度比阈值，既能拦截把说明文字原样抄回的假答案，又不会误杀合法短答案或首句引题的长简答；`REFUSAL_RE` 拦截模型拒答话术，并在独立 `#diag` 诊断栏固定展示失败题干摘要（不会被轮询更新的 `#action` 覆盖）

### 题干和选项是图片的题

探测层在克隆前直接基于活 DOM 过滤隐藏/装饰图（`display:none` / `.f-dn` / `aria-hidden` / `opacity:0` / `role="presentation"`）并记录已解析的 `currentSrc`，通过树路径映射精准摘除选项容器（防止非 `<label>` 选项图泄漏进 `stemImages`），再按「选项图优先、单题最多 12 张」的配额规则与「题干图片 → 选项 A → 选项 B …」的顺序发给模型：

- 优先直传 `https://` 地址，保留 `data:image/` 内联公式图；仅对网易/MOOC 域名将 `http://` 升级为 `https://`
- 若模型因防盗链或登录态拉图失败（HTTP 4xx / 拉图报错），`background.js` 在严格 SSRF 防护（拒绝内网/回环/元数据/第三方明文 HTTP）与大小/时间预算（单图 4MB、单题总计 10MB、单图 15 秒超时）内安全代拉转 `data:` 重试一次；仅对 `icourse163.org` 携带 `credentials: 'include'`，对 CDN 等其他域名一律 `credentials: 'omit'`
- 视觉请求单次超时自动放宽至 90 秒起步，默认使用 `imageDetail: 'high'`

### 填空题与受控输入

针对 Ant Design / React 受控输入框，采用「`focus` + `select` + `execCommand('insertText')` → 原生 `value` setter + `input`/`change`/`keyup` → 延迟回读复查 + `blur`」多层兜底；对 `<input type="number">` 使用 `parseLeadingNumber()` 剥离单位（如 `12.5 m/s2` → `12.5`），同时保留 `1/18`、`1:2` 等分数与比例。

## 选择器校准与全帧探测

识别题目时优先使用设置页配置的 `quizContainer`，其次使用 `.u-questionItem`，最后走受限启发式探测（过滤搜索、登录、筛选、课件页码等无关表单控件）。

自动探测不理想时：

1. 在课程页按 F12 查看目标元素的 class 或 id，填入设置页对应的 7 项选择器（视频、题目容器、题干、选项条目、章节目录项、下一节按钮、提交按钮）
2. 点「探测当前课程页」：设置页通过 `PROBE_ALL_FRAMES` 一次聚合顶层与所有已注册子 iframe 的结果，输出目标页面标题/URL、探测帧数、视频/课件/讨论区状态、页面控件计数、全部 7 项选择器匹配数，以及每道题的题干（纯图片题干标注为 `（纯图片题干）`）、选项与作答位详情

## 自动化测试与自测

项目零外部依赖，直接在仓库根目录运行单条命令即可完成全部回归验证：

```bash
npm test
```

也可按阶段单独运行：

```bash
npm run lint:syntax   # 全部运行时/共享 JS 语法检查 + manifest.json 资源与默认开关校验（10 项）
npm run test:unit     # 全部 Node 单元测试（5 个 *.test.cjs 文件，59 项）
npm run test:browser  # 启动 127.0.0.1 临时静态服务 + Headless Chrome/Edge 并发跑完 35 个浏览器夹具套件（197 项断言）
```

如需指定浏览器二进制路径，可设置环境变量 `CHROME_PATH`。

各测试套件覆盖范围：

1. **Node 单元测试（`test/*.test.cjs`，59 项）**：
   - `test/config.test.cjs`：`shared/config.js` 默认值、UMD/无 `URL` 兜底、官方 vs 自定义端点模型迁移、`validateBaseUrl`、`safeDeepMerge` 原型污染防护、`normalizeSettings`、`redactSettings`、`isCourseUrl`
   - `test/background.test.cjs`：`TRUSTED_CONTEXTS`、废弃 `SAVE_SETTINGS` 拒绝、发送方鉴权矩阵（popup / 全标签 `options_page` / 课程内容脚本 / 网页子帧）、`TEST_API` 限流与不回退旧 Key、图片安全代拉与 SSRF/凭据隔离、401/402/404 致命错误、`response_format` 400 回退、平衡 JSON 解析、停止取消在途请求、心跳续期（>2 分钟）与 30 秒 TTL 帧活动剪枝、讨论记录去重上限、`PROBE_ALL_FRAMES` 聚合、`storage.onChanged` 脱敏广播
   - `test/options.test.cjs`：表单校验、自定义端点模型保留、空自定义模型拦截、明文 HTTP 告警、直接申请权限与切源撤销、`storage.onChanged` 冲突保护、`PROBE_ALL_FRAMES` 7 选择器预览、测试题错答告警、脱敏导出与保 Key 导入
   - `test/popup.test.cjs`：`isCourseUrl`、非课程页禁用并暂停轮询、`{ frameId: 0 }` 状态渲染、红色 `.stop`、缺 Key 横幅、未注入页刷新按钮、点击锁与错误保持期、API 异常兜底
   - `test/quiz-helpers.test.cjs`：`cleanText`、`isStemEcho` 比例阈值、`formatRichAnswer` 代码标识符与公式排版、`parseLeadingNumber`
2. **浏览器 HTML 夹具（Headless Chrome，35 套件 / 197 断言，均可直接用 `python -m http.server 8899 --bind 127.0.0.1` 在浏览器中手动打开）**：
   - `test/mock.html`（37 断言）：通用/MOOC 题型识别、富文本与纯附件作业题、题干防误删、非 `<label>` 选项图防泄漏、多 `<textarea>` 填空、单复选框防劫持、活 DOM 隐藏图过滤与 12 图选项优先配额、`img`/`svg` 课件检测、7 选择器 `probeControls`
   - `test/frames.html`（6 断言）：基于后台帧总线（`FRAME_HEARTBEAT` / `FRAME_CLEAR` / `GET_FRAME_ACTIVITY` / `FRAME_LOG` / `FRAME_DIAG`）的跨 frame 等待、日志/诊断转发与停止清理
   - `test/slides.html`（7 模式）：默认、`manual`、`stuck`、`pointer`、`surroundings`、`img-svg`（非 canvas 课件）、`multi-jump`（跨页跳转）
   - `test/harness.html`（25 模式 + 未知 `?mode=` 守卫）：默认、`partial`、`discuss`、`stuck`、`image`、`essay`、`essay-math`、`echo`、`refuse`、`manual-submit`、`draft`、`bad-stem`、`stale-toast`、`blocked-video`、`attachment`、`url-catalog`、`video-quiz`、`stop-answer`、`stop-confirm`、`submit-retry`、以及新增的 `spa-video-reuse`（SPA 复用已播完 `<video>` 防误跳）、`fatal-auth`（401 即停）、`multi-partial`（多选半填拦截 + `<label>` 点击回退）、`dropdown-nav`（`cid` 优先 + 结构化非中文下拉切换）、`modal-unmount`（提交后弹窗卸载确认）

## 运行模型

每轮 `tick()` 先计算一次目录与 `unitKey`，若检测到 SPA 切节则在 `surveyUnit()` 之前执行 `resetUnitState()` 清理上一节状态，随后评估当前单元状态并推进：

```
surveyUnit() 给出四项状态：

  video    done | playing | none
  quiz     done | pending | none
  discuss  done | draft | pending | none
  slides   done | pending | none

推进条件：四项均非 playing / pending / draft，且无繁忙子 frame
```

核心规则：

1. **「有内容」与「已完成」严格分离**：未填完、未提交、有草稿、无法识别或仅附件题均为 `pending` / `draft`，绝不静默跳过；所有未完成题均耗尽 3 次重试或收到 401/402/404 致命错误时立刻停下提示
2. **推进出口唯一**：所有翻页统一走 `maybeAdvance()`（防重入 + 6 秒防抖），推进后等待页面位置确认变化
3. **每进一节先自检**：单轮只探测一次单元上下文，对已填完题块复用 `WeakMap` 缓存，空子帧自动退避轮询频率以降低页面开销
4. **后台总线跨 frame 协作**：子帧通过 `FRAME_HEARTBEAT`（5 秒心跳，30 秒 TTL 过期剪枝）与 `FRAME_CLEAR` 同步繁忙态，顶层经 `GET_FRAME_ACTIVITY` 判定是否放行，并接收转发的 `[子帧]` 日志与诊断

## 已知限制

- 仅注入 `https://*.icourse163.org/*`；若单元测验位于其他域名的跨域 iframe 内，需在 `manifest.json` 补充对应 `matches`
- 自动播放受浏览器媒体策略限制，有声播放被拦时会尝试静音兜底，若仍被策略拦截需手动点一次播放
- 大模型答案不保证 100% 正确，尤其是记忆型多选题；图片题按张计费，单题上限 12 张，页面题多时需关注 token 消耗
- 官方 DeepSeek 接口的图片题需使用 `deepseek-flash`（`deepseek-v4-pro` 不支持视觉输入）；自定义兼容接口不受此硬限制，需确保所选模型支持图片输入
- 独立作业页没有课程目录或「下一节」按钮，答完提交后会自动停止并提示手动返回目录；学术诚信勾选框不会被自动勾选；仅上传附件的作业题会立刻停下提示手动上传
- 视频学时上报由平台自身逻辑控制，过高倍速（如 16x）可能触发平台异常校验；电脑休眠/系统挂起时浏览器停止执行，保活音频仅对切后台标签页有效（20kHz 极低增益，个别耳机若听出底噪可在设置中关闭）
- 讨论区防重优先使用 URL 的 `cid`/`id`（由后台串行去重并保存最近 200 条），缺失时退回题干前 80 字

## 技术要点（可写进作业报告）

- **零构建模块化 MV3 架构**：`shared/config.js` 以 UMD 方式同时兼容 Service Worker（`importScripts`）、扩展页面、Content Script 和 Node 测试；内容层拆分为探测（`probe-core.js`）、面板（`panel-ui.js`）、作答引擎（`quiz-engine.js`）和编排器（`content.js`）
- **最小权限与安全隔离**：`permissions` 仅申请 `storage` 和 `activeTab`（不含 `tabs`），`host_permissions` 覆盖 `icourse163.org`、`api.deepseek.com` 及网易 MOOC 图床 CDN（`*.nosdn.127.net` / `*.127.net` / `*.126.net`），自定义端点经 `optional_host_permissions` 按需授权并切源自动撤销；`storage.local` 限制为 `TRUSTED_CONTEXTS`，后台对所有消息执行严格的发送方鉴权与脱敏广播
- **稳健的 AI 调用链**：Service Worker 内置引用计数 20 秒保活、每标签页请求去重与并发上限（2）、基于 `AbortController` 的停止即取消、总预算保护与抖动指数退避、结构化致命错误即停、`response_format` 400 自动回退、平衡大括号 JSON 解析以及带 SSRF/凭据隔离的图片代拉内联回退
- **DOM 探测与 SPA 可靠性**：活 DOM 树路径映射摘除选项不破坏题干关键词、活 DOM 过滤隐藏图并按选项优先分配 12 图预算、SPA 切节前置 `resetUnitState()` 与复用 `<video>` 残留 `ended` 保护、多选目标集追踪防半填提交、随堂弹窗提交卸载确认、结构化 `.j-up` 下拉导航及 Shadow DOM 样式隔离

## 免责

本项目用于课程作业和本机技术验证。用它提交真实课程考核可能违反平台用户协议和学校学术规范，后果自负。
