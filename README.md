# 运行监控（dsh-run-monitor）

DSH Web 界面插件。在左侧栏页脚区提供「筛选 + 运行监控入口」：点开入口是贴着侧栏的浮窗；在工作区上方切到「监控中」则直接在看板里列出会话，按状态分组：**关注中 / 待回复 / 未读 / 执行中**。点任意一条直接跳到那个对话。

## 它解决什么

同时开几个会话时，哪些在跑、哪些在等你回答、哪些刚跑完还没看，原本只能靠翻侧栏历史判断。这个插件把这三类集中到一个浮窗里，并在状态发生变化时通知你——不用盯着某个会话也能知道它需要你了。

## 功能

**状态分组**

![tmp1](./tmp1.png)


| 分组 | 判定 |
| --- | --- |
| 关注中 | 被标记「关注此会话」，且当前不处于待回复 / 未读 / 执行中 |
| 待回复 | 宿主的 `sessionStatus.pendingInteraction` 非空 |
| 未读 | 已完成且未在执行：宿主 `completionUnread` 为真，或被显式标为未读 |
| 执行中 | 宿主快照为运行中，或 `sessionStatus.running` 为真（主轮次已结束但子任务仍在跑也保持执行中） |

- 每个会话只会出现在一个分组，优先级：待回复 > 执行中 > 未读 > 关注中。
- 没有数据的分组收缩为一行（圆点 + 状态名 + 数量 0），不可折叠。

- 实时状态合并宿主快照与 `useSessionStatus` 投影：投影只做升级（待回复 / 运行中 / 未读），不会把快照里的执行中或待回复降级；投影缺失时直接用快照。
- 每条任务以 **目录徽标 + 标题** 呈现，徽标是任务所属工作区（优先取工作区标题，其次取 `session.header.cwd` 的路径末段），按工作区分组一目了然。
- 子代理（subagent）会话不纳入监控——它们是主任务的内部步骤，混进来只会淹没真正的任务。
- 但主会话是在**等子任务**还是真的干完了，靠子代理是否还在跑区分：主轮次已结束而子代理仍在运行，该任务保持「执行中」，副标题显示「子任务运行中」，不会提前报完成。
- 「已完成」是否留在未读以宿主的 `completionUnread` 状态投影为准，换个标签页、重开页面结果一致；显式「标为未读」会在本地覆盖，宿主不提供状态投影时才退回本地已读记录。

**侧栏气泡**

入口按钮右侧按状态显示数量：待回复（红）、执行中（黄）、已完成（蓝）。窄栏（56px 图标栏）只显示最紧急的一个。气泡与浮窗共用同一份判据，两边数字不会打架。

**工作区 tab**

![tmp2](./tmp2.png)

在侧栏页脚区（设置/知识库那排图标上方）放一块「筛选 + 入口」，两行同属一个容器、共用页脚那层背景色。

- 位置固定在页脚区顶部，不随工作区内容滚动；两行之间只有一道 1px 分隔线，视觉上是一个整体。
- 「全部」显示工作区树；「监控中」隐藏工作区树，在同一位置列出四个分组：关注中 / 待回复 / 未读 / 执行中，列表单独滚动，切回「全部」恢复。
- 在「未读」里点开一个会话不会立刻消失：整行用蓝色底和蓝色描边高亮，等你打开下一个会话或切回「全部」时才真正释放。
- 窄栏（56px）下入口仍由 DSH 页脚槽位渲染，筛选项自动隐藏。
- 宿主改版导致 `.bw-root` / `.bw-tree` / 页脚列定位失败时，Tab 和监控列表会自动退回左下角浮层，不隐藏原工作区树，也不影响原有操作；页面恢复可定位后会自动回到侧栏原位。

**关注此会话**

![tmp4](./tmp4.png)

- 工作区会话的右键菜单与监控列表行尾的星标都能切换关注：右键项在已关注时变为「取消关注此会话」；星标已关注为实心黄色，未关注为空心描边。
- 关注的会话若正在执行、等待回复或未读，仍归入对应分组；这些状态都结束后才显示在「关注中」分组。
- 关注状态保存在浏览器 `localStorage`；关注的历史会话即使不在当前运行会话列表里，也会由宿主按需补全显示。

**通知**

![tmp5](./tmp5.png)
![tmp6](./tmp6.png)

- 只在状态**发生变化**时触发，首次看到不响。
- 页面在前台且有输入时：用贴在入口上方的**内部气泡**提醒，3 秒自动消失，点一下跳转。
- 窗口失焦、被切走，或闲置超过 30 秒：发**系统通知**，点击会聚焦窗口并跳转。
- 系统通知的标题带状态前缀，形如 `【已完成】<任务名>` / `【待回复】<任务名>`，正文给目录与提问摘要。
- 浮窗顶部两个开关可分别关掉内部 / 外部通知；每个开关旁边有「测试」按钮，用来验证该通道是否可用。

**完成热力图**

![tmp3](./tmp3.png)

标题栏「统计」按钮（刷新右侧）切到统计页：一张按周成列的日历，每格一天，颜色越深表示当天完成的会话越多。

- 只统计列表中「已完成」的会话（子代理不计；仍在等子任务的父会话也不算完成）；同一会话在同一天只计一次，之后又在别的日期完成会再计一次。
- 按 Asia/Shanghai 本地日期分桶，没有完成的日期也占一格（空底色），还没到的日子淡显。
- 悬停显示「日期 · 完成 N 次」，统计卡右上角给出区间总量。
- 范围固定为最近 13 个完整周（周一开头、含本周），更早的完成不计入；数据来自 `GET /run-monitor/api/stats`。
- 完成时间取会话日志里 `turn/end` 事件的真实时间，不用创建时间或当前时间兜底；取不到时间的会话计入 `unattributed`，不落格。
- **记录是持久化的**：插件把观察到的每次完成写进 `~/.dsh/run-monitor/stats.json`（按会话 id 记录完成时间），所以重启、重装、归档会话都不会让已有格子消失。第一次安装后会在后台慢慢补齐之前的会话历史（`pending` 表示还没读完的会话数）。

## 安装

已发布到 npm：[`dsh-run-monitor`](https://www.npmjs.com/package/dsh-run-monitor)。源码即产物，不需要编译，也没有第三方依赖。

```bash
# 从 npm 安装最新版
dsh plugin --profile desktop add dsh-run-monitor

# 或锁定到指定版本
dsh plugin --profile desktop add dsh-run-monitor@0.5.1
```

也可以直接从 GitHub 安装（适合想跟 `main` 或某个 commit 的情况）：

```bash
# 安装默认分支
dsh plugin --profile desktop add github:Yven/dsh-run-monitor

# 或显式指定分支 / tag / commit 来锁定版本
dsh plugin --profile desktop add github:Yven/dsh-run-monitor#v0.5.1
```

`dsh plugin` 会把包转发给 profile 目录里的 pnpm 安装，成功后把 `dsh-run-monitor` 登记进 profile 的 `dsh.profile.bundles`——正是这一步让插件真正生效。装完刷新页面即可。

**升级**：把版本号换成新版本（npm 方式）或把 `#` 后面换成新的 tag / commit（GitHub 方式）再执行一次即可替换。客户端 bundle 的修订号由宿主按包文件变化计算，重装或升级后刷新页面即加载新的 bundle，不依赖 `package.json` 的 `version` 是否变化。

**本地开发**：也可以直接从工作目录安装，改完先移除再装同一目录：

```bash
plugin_manager: remove_bundle  target: dsh-run-monitor
plugin_manager: install_bundle target: <本目录绝对路径>
```

改动后按上面的方式重新安装并刷新页面即可加载新的 bundle；宿主按文件变化更新修订号，不用为此 bump `version`（发布 npm 包或打 tag 时才需要更新版本号）。

## 结构

```
dsh-run-monitor/
├── index.js            Host 半：注册 /run-monitor/api/list，推导任务状态
├── client.js           客户端半：侧栏入口、浮窗、通知、样式
├── cordis.patch.yml    插入 bundle 的 patch
├── icon.svg            侧栏图标
├── package.json        dsh.bundle / dsh.client 清单
├── LICENSE             MIT 许可
├── .gitattributes      固定 LF
└── .gitignore
```

**Host 半**（`index.js`）导出 `inject = ['webServer', 'sessions']`，用 `ctx.webServer.register` 注册三个只读路由：`GET /run-monitor/api/list` 返回快照，`GET /run-monitor/api/stream` 是变化推送流，`GET /run-monitor/api/stats` 返回完成热力图的按日聚合。列表返回：

```json
{ "ok": true, "now": 1700000000000,
  "tasks": [ { "id": "session-…", "title": "…", "state": "running",
               "group": { "label": "项目名", "path": "D:\\work\\项目名" },
               "lastActivity": "…", "createdAt": 0, "updatedAt": 0 } ] }
```

工作区标题来自 `workspaceRegistry`，目录路径来自 `session.header.cwd`（不再读取已移除的 `Workspace.path`）。Host 仍会从会话事件流尾部推导一份兜底状态：向后找最近的 `turn/start` 或 `turn/end` 确定轮次开合（窗口不够就成倍放大，上限 8000 条），再看最后几个事件里是否有未结算的提问类工具调用。列表最多返回 200 条，按最近活动排序。

**客户端半**（`client.js`）通过模块加载器注册以下挂载点：

- `sidebar.footer.action` —— 侧栏底部入口按钮；
- `shell.overlay` —— 工作区「全部 / 监控中」Tab 与监控列表；
- `shell.overlay` —— 浮窗本体（点击外部或按 Esc 关闭，窗口缩放时重新吸附）；
- `shell.overlay`（另一个 id）—— 内部通知气泡。

右键菜单项通过 `ctx.inject(['contextMenus'], ...)` 注册为可选能力：宿主不提供该服务时只是没有这两项菜单，其余功能不受影响。客户端的 `dsh.client` 不声明 `inject` 界面包；`useSessionStatus` 通过 slot 的 props 渐进获取，`contextMenus`、`locale`、`uiWorkspace` 与状态表都按可选能力读取，客户端 Cordis 的 `inject` 只有 `slots`，避免可选依赖缺失时阻塞插件加载。

侧栏气泡与浮窗由 Host 的推送驱动：`/run-monitor/api/stream` 是一条 server-sent events 流，Host 监听 `session/event`、`agent/status`、`session/created|disposed` 等内核事件，把一串事件按 250ms 合并成一次「有变化」的推送（不带数据，状态仍由 `/list` 现算）；客户端收到后 120ms 防抖刷新一次快照。流断开时浏览器自动重连，重连后立刻补一次刷新；拿不到推送的环境退回轮询（浮窗打开 15 秒、关闭 60 秒）作为保底。

## 兼容性与样式

- 最低支持的 DSH 版本为 **0.2.3**（`engines.dsh` 为 `>=0.2.3`）：Host 路由注册带 `auth: 'required'`，需要该版本起才有的路由准入。更旧版本会被宿主的插件兼容性检查拒绝激活。
- 实时状态、页脚/工作区 DOM、通知与右键菜单都是渐进增强：对应依赖缺失或行为变化时，退回 Host 推导状态、可见浮层或无该项能力，不会让工作区树、侧栏入口或已有会话操作失效。
- 样式只使用宿主主题令牌（`--dsw-alias-*`、`--dsw-specific-*`），明暗主题切换自动跟随；不写死颜色。
- 文案按宿主 locale 服务注册中英文，未取到字典时回退中文。
- 系统通知的 tag 用 FNV-1a 把会话 id 压到 32 位并拼接事件时间戳，控制在 32 字符内——Windows 会静默丢弃超过 64 字符的 tag，通知根本不弹。

## 已知限制

- 列表默认只包含**活着的会话**（Host 侧 `sessions.list()`）；被标为未读或关注的会话即使进程重启前已完成，也会按 `?pinned=` 从会话记录里补全显示。
- 状态由事件推送驱动，正常情况下变化后约 0.3 秒可见；推送不可用时退回轮询，最坏 15 秒 / 60 秒。
- 系统通知需要浏览器授权；未授权时该通道自动退回内部气泡。
