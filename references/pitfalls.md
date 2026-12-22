# 踩坑与修复记录

按"发现顺序"记录，每条都对应真实故障。**改动 runner 前请先读完本文**。

---

## 1. 可访问性树点不动 Vue 自绘 div（立项原因）

**现象**：浏览器侧边栏可访问性扩展/代理只能操作可访问性树里的元素（button/input/tab）。智慧树的知识点行、资源卡片、播放器控件全是自定义 `div`，无 `role`、不可聚焦 → 点击索引根本拿不到，连"打开一个知识点"都做不到。

**验证过程**：搜索结果行不可点、`Enter` 只筛选不跳转、`Tab` 抓不到焦点、点击索引报 `element reference does not belong to the current document`。

**结论**：必须绕过可访问性树，用 CDP 直接操作 DOM（`Runtime.evaluate` + `element.click()`）。本技能的全部脚本都建立在这个选择上。

---

## 2. Edge 153 拒绝「默认用户目录 + 调试端口」

**现象**：`msedge.exe --remote-debugging-port=9222` 启动后 CDP 9222 连接被拒。

**原因**：Chromium 136+ 起（Edge 153 同样），**使用默认 user-data-dir 时会直接忽略 remote-debugging 参数**（安全策略）。

**修复**：必须传独立 `--user-data-dir`。见 `scripts/launch-edge.ps1`。

---

## 3. 登录态无法复制（Cookie 库被独占锁）

**现象**：想复用用户主浏览器的登录态，拷贝 `Profile\Network\Cookies` 时报 `being used by another process`，用 `FileShare.ReadWrite` 共享读也失败。

**修复**：不折腾复制，改为**在镜像实例里单独登录一次**。登录态长期保存在镜像 profile 中。这也让自动化与用户日常浏览器完全隔离，互不干扰。

---

## 4. 低完整性令牌下 Edge 起不来 / 杀不掉进程

**现象**：在受限沙箱（workspace-write）下 `Start-Process msedge.exe` 后进程立刻退出；`taskkill` 报 `Access denied`。

**原因**：沙箱下的文件/进程限制让 Chromium 无法完成初始化（要写注册表与系统临时区）。

**处置**：需要 `danger-full-access` 权限运行浏览器相关命令；日常推进阶段脚本本身只写工作区目录，不受影响。

---

## 5. 导航竞态：探针打在旧文档上

**现象**：`Page.navigate` 之后立刻探测，读到的是**上一个知识点**的 DOM，把上一条视频的时间轴误当成"划选片段 0:01-15:15"，导致每个知识点白等十几分钟。

**修复**：等待条件从「卡片存在」改为「URL 命中目标 kid **且** `readyState==='complete'`，连续两轮命中才算稳定」，并额外 sleep 2.5s 给资源列表渲染。

---

## 6. 划选片段只在资源抽屉打开时才存在

**现象**：直接读 `.segment-btn` 常常读不到。

**修复**：片段信息只在点开资源后读取（`parseSegment` 重试 6 次），并对结果做合法性校验（`0 <= start < end <= duration+5`）。

---

## 7. 只看第一个视频 → 进度卡在 33%/50%/67%

**现象**：`决策类别` 播完第一个视频后进度停 67%，反复重播同一个视频无效。

**原因**：`s.cards.find(c => c.isVideo)` 只取第一个视频；而该知识点有 **2 个必学视频**（4.2理性决策 + 4.3直觉决策 + PPT = 3 个必学资源，2/3=67%）。

**修复**：改为**遍历所有未完成的必学资源**（视频顺序播放、图文点开即完成、选学跳过）。进度公式也据此确认：`学习进度 = 已完成必学资源 / 必学资源总数`。

---

## 8. 页面内卡片状态陈旧 → 重复播放

**现象**：视频明明已经播完并计分，但页面上的卡片仍显示 `0%`，runner 判定未完成又重播一遍（每个视频白等 8–13 分钟）。

**修复**：每完成一个资源后 **reload 学习页**，用服务端最新状态决定下一步（10 秒成本换十几分钟）。

---

## 9. ★ 页面 hidden → 视频照播但平台不记账（最难的一个）

**现象**：4 路并行时所有视频 `readyState=0` 一个字节都不下载；后来单路也不时出现"播完只记 2%/0%"。

**排查链**：
| 假设 | 验证 | 结论 |
|---|---|---|
| 并发被限流 | 关到只剩 1 个标签页仍卡死 | ❌ |
| 网络/鉴权问题 | 页面内 `fetch` 视频地址返回 HTTP 206 有字节 | ❌ |
| 窗口最小化 | Windows 侧 `IsIconic=False`、`IsWindowVisible=True` | ❌ |
| **窗口被完全遮挡** | 页面 `visibilityState=hidden`，把窗口置顶后立刻 `readyState=4` 正常播放 | ✅ |

**机制**：Chromium 的窗口遮挡检测（`CalculateNativeWinOcclusion`）把被完全遮住的窗口判为 `hidden`；此时**新媒体元素不开始加载**，已在播放的虽继续但页面心跳定时器被节流 → 平台只收到极少的观看时长。

**修复（两层，缺一不可）**：
1. 启动参数 `--disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows --disable-renderer-backgrounding`
2. **把 4 个窗口置顶**（`HWND_TOPMOST`）并排到屏幕角落 —— 实测光靠 flag 不够，置顶才稳定

**副作用与对策**：置顶窗口会挡住用户屏幕，所以跑完要 `windows-topmost.ps1 -Mode normal` 取消置顶；守护进程每 5 分钟自动校正一次。

---

## 10. 窗口只增不减 → CDP 争用超时

**现象**：日志出现 `CDP timeout: Runtime.evaluate`，窗口越开越多。

**原因**：旧版 `Tab.close()` 只断开 WebSocket，**没有关闭浏览器 target**；每次"连续异常重建标签页"就泄漏一个窗口。

**修复**：
- `Tab.close()` 改为真正调用 `Target.closeTarget`（并保留最后一个页面，避免 Edge 因最后一个页面关闭而整体退出）
- 启动时 `adoptWindows()`：**复用已有窗口**、关闭多余窗口、不足才新建
- worker 跑完不关窗口，留给下一轮复用

---

## 11. 守护进程的必要性：`^C` 打断

**现象**：脱离会话启动的 runner 在日志末尾留下 `^C` 后消失（会话休眠/进程组信号）。

**修复**：`supervise.ps1` 每分钟检查心跳文件与进程，异常自动重启；同时负责浏览器保活与窗口置顶。

---

## 12. PowerShell 的 `0x80000000` 陷阱

**现象**：防休眠脚本报 `无法将值 "-2147483645" 转换为类型 "System.UInt32"`，`flags` 一直为空值 —— **守卫实际上是坏的**。

**原因**：PowerShell 把 `0x80000000` 字面量解析成 Int32 负数，`[int64]` 强转发生在解析之后，救不回来。

**修复**：直接写十进制 `$flags = [uint32]2147483651`。

---

## 13. 误显示 Chromium 内部辅助窗口

**现象**：执行窗口排布后屏幕上多出 12 个小空窗。

**原因**：脚本对镜像实例的**所有**顶层窗口调用了 `SWP_SHOWWINDOW`，把原本隐藏的内部窗口也显示出来了（`Chrome_WidgetWin_0` 隐藏宿主窗口、`Base_PowerMessageWindow` 电源消息窗口、`crashpad_SessionEndWatcher` 崩溃报告会话监视器、`MSCTFIME UI`/`Default IME` 输入法窗口）。

**修复**：只对 `Chrome_WidgetWin_1` 且**有标题**的窗口做置顶排布，其余辅助窗口一律 `SW_HIDE` 恢复隐藏。

---

## 14. 后台任务会被会话休眠回收

**现象**：一次 6 小时无人值守任务在会话休眠 7.5 小时后消失（runner 与防休眠守卫同时被清）。

**修复**：用 `Invoke-CimMethod Win32_Process Create`（父进程是 WMI 服务）脱离会话启动 + 守护进程兜底。

---

# 第二批：审查后修复（多视角代码审查 → 逐条复核）

以下每条都是**已确认属实**的缺陷，按严重度排列。

## 15. CDP 端口裸奔：`--remote-allow-origins=*`（critical 的前置）

**现象**：`launch-edge.ps1` 启动参数里带着 `--remote-allow-origins=*`。

**原因**：该参数会**关闭 CDP 的 Origin 校验**，于是本机任意网页（任何你打开的网站）都能连上 9222 并接管这个**保存着智慧树登录态**的会话——读 cookie、以你的身份操作。而本技能的 CDP 客户端是 Node 内置 WebSocket，**根本不发送 Origin，并不需要这个参数**。

**修复**：删除该参数并留下注释说明；同时给 `Test-Cdp` 增加**对端身份校验**（`/json/version` 的 `Browser` 必须含 `Edg/`），避免 9222 被别的 CDP 实例占用时误接管**用户自己的浏览器**（`launch-edge.ps1` 与 `supervise.ps1` 都要校验）。

> 若将来接入会带 Origin 的第三方 CDP 工具，应改用**精确来源白名单**，而不是恢复 `*`。

---

## 16. WMI 子进程不继承环境变量 → 参数静默回落（M1）

**现象**：以 `-TargetFraction 0.9` 之类的参数启动守护进程，runner 实际用的却是 0.97；`KP_BUDGET_MIN`、`ZHS_PROFILE`、`DRY_RUN` 同理。

**原因**：`Invoke-CimMethod Win32_Process Create` 建出来的进程**不继承用户会话的环境变量**（父进程是 WMI 服务）。旧版 `supervise.ps1` 的 cmd 串只 set 了 `ZHS_WORKDIR/WORKERS/ZHS_PORT` 三个，其余全部静默回落到默认值。

**修复**：启动命令里**显式 set 全部相关变量**（`TARGET_FRACTION`/`KP_BUDGET_MIN`/`ZHS_PROFILE`/`POLL_MS`/`DRY_RUN`/`RESET_ATTENTION`/`ZHS_WS_FALLBACK`）；同时把参数值写进本进程 `$env:`，供其它子脚本继承。
命令改用 `-EncodedCommand`（base64/UTF-16LE）传递，彻底绕开 cmd 的引号与代码页问题——工作目录含空格、单引号、中文都不会出错。

---

## 17. `*> $null` 吞掉「窗口置顶失败」（M1）

**现象**：视频照播，进度却一直不涨，日志里**什么都没有**。

**原因**：`supervise.ps1` 调用 `windows-topmost.ps1` 时用 `*> $null` 把输出全丢了。而"窗口没被置顶 = 页面被判 hidden = 心跳被节流 = 平台不记账"，**正是本技能要解决的核心故障**，却是静默失效的。

**修复**：去掉 `*> $null`，子脚本输出重定向到 `<workdir>\supervisor-console.log`，**退出码记入 `supervisor.log`**。现在置顶失败会明确出现在日志里。

---

## 18. WMI 查询抖动被误判成「进程不存在」（M4）

**现象**：偶发地连续重启 runner，进程越堆越多。

**原因**：`Get-RunnerProc` 用 `-ErrorAction SilentlyContinue` 吞掉 CIM 查询异常，返回空 → 上层读成"runner 不存在"→ 重新拉起。

**修复**：区分两种结果——**查询抛错返回 `$null`**（本轮跳过判断、不重启），**查询成功且为空返回空数组**（才重启）。PowerShell 里用 `return ,@(...)` 保住空数组不被展开成 `$null`。keepawake 的存活判断同样处理。

---

## 19. 守护进程永不退出（M5）

**现象**：任务早就跑完了，守护进程还每 30 分钟空转访问一次平台；而且每 5 分钟重新置顶，和文档说的"跑完取消置顶"直接冲突。文档里也没有"如何停止"。

**修复（D1）**：
- 连续 `MaxIdleRounds`（默认 3）轮发现"runner 不在 **且** `.idle` 存在" → 自动收尾退出
- 收尾动作固定为：停 runner（按需）→ 停 keepawake → `windows-topmost.ps1 -Mode normal` 复位窗口层叠
- 新增 `stop.ps1`（写 `.stop` 哨兵 + 等待优雅退出 + 超时兜底强杀 + 清理孤儿进程 + 取消置顶）
- `.idle` 由 runner 在"队列为空"时写出；守护进程每次启动 runner 前先删掉它，避免**旧哨兵骗出假空闲**

---

## 20. state 文件被截断 → 永久崩溃循环（H3）

**现象**：守护进程强杀（这是文档化的机制）恰好撞上写 state 的瞬间，JSON 被截断；下次启动 `JSON.parse` 直接抛错，**连 FATAL 日志都没有**，进度全失，守护进程还把它拉成每分钟一次的崩溃循环。

**修复**：① `saveState` 写 `<file>.tmp` 再 `renameSync` **原子替换**；② 读 state 包 try/catch，失败就把原文件改名 `state-<key>.json.corrupt-<时间戳>` 备份，按空状态继续并告警；③ `courses.json` 解析失败给出清晰提示。

---

## 21. scanCourse 阈值过高 → 小课程拖垮整轮（H2）

**现象**：某个知识点少于 5 个的**合法小课程**让扫描白等 90 秒后抛 FATAL，**同一 `courses.json` 里其它课程一起被拖垮**，再被守护进程拉成崩溃循环。

**修复**：① 阈值从 `>= 5` 降到 `>= 1`；② `scanCourse` 调用包 try/catch，单课程失败只记日志并跳过；③ 只有**全部课程都失败**时才 `exit(1)` 并给明确错误。

---

## 22. 弹题知识点每轮重播（M8）

**现象**：含弹题的知识点每轮都重新播到弹题点再跳过，白等好几分钟并重复写日志；而文档口径是"记录并跳过"。

**修复（D2）**：队列默认**跳过** `needs-attention` 的知识点；需要重试时显式设 `RESET_ATTENTION=1`。

---

## 23. 课程卡识别错误：重扫时重复登记、课程名为空（计划外发现）

**现象**：账号只有 2 门课时，`scan-courses.mjs` 却输出 4 条记录、`name` **全是空字符串**，另有 5 张卡报"未解析到课程 URL"。

**原因**：旧版取"innerText 最短的、含『学习进度』的元素"再按索引点击。实测同一张课程卡会命中**多个嵌套层**（15 个命中里只有 2 个是最内层），于是：

- 同一门课被反复登记 → 重复条目
- 点到的是嵌套子元素，祖先链里没有真正的卡片 → 点击无效、拿不到 URL
- 课程名用 `text.split('学习进度')[0]` 提取，而命中的最内层元素文本**恰好就是**"学习进度" → 切出空串

**修复**：

1. 只取含「学习进度」的**最内层**元素（`!children.some(含学习进度)`）——每张卡恰好一个
2. 由它上溯到单卡容器 `.content-main-item` 再 `click()`
3. 课程名改取卡片内的 `.major`；首行若为「课程名+班级」粘连（如 `示例课程2026年秋冬学期班级01-04`），用 `/^(.*?\d{4}年[^0-9]*?学期)/` 截到「…学期」
4. 按 `courseId|catalogId` 去重；`key` 保证唯一（旧版算出了 `key` 却没用它，实际写的是另一种命名，重复课程会撞名）
5. 覆盖既有 `courses.json` 前比对旧 key，提示哪些 `state-<key>.json` 将不再被引用

**验证**：同一账号重扫 —— 卡片 9 → **2**，名称 空 → **正确**，4 条重复 → **2 条**，解析失败 5 → **0**。

---

## v2 新坑（2026-12-21 实测）

### 24. 掌握度「去提升」按钮初始是「建设中」

`learnPage` 的 `.simplified-mastery__action` 元素先渲染、文本初始为「建设中」，异步拿到掌握度后才变「去提升」。不等文本就判断会误报「该知识点当前不可提升」。v2 的 `zhs-mastery.mjs start` 已改为等待按钮文本匹配 `去提升|去答题|去练习|开始|继续`。

### 25. 掌握度答题不在 learnPage，而在 studentexamcomh5

点「去提升」先到 `/masteryHistory/...`，还要点 `.improve-btn`（去提升 →）才跳 `studentexamcomh5.zhihuishu.com/studentReviewTestOrExam/...`。它是另一个前端（作业考试），DOM 与主站不同：`.questionContent`、`ul.radio-view`、`.checkbox-views`、`.custom-tree-answer-normal`、`.reviewDone`。

### 26. 最后一题要切题后才计入答题卡

在第 N 题（最后一题）点选后，`答题进度` 仍可能是 (N-1)/N（实测 83.3%）、答题卡最后一格仍 `no-answer`；点一下答题卡第 1 题再回看才变 100%。**不能在未核对答题卡前点提交**；v2 submit 填完会点回第 1 题并循环核对 `answered === total`。

### 27. 掌握度 97% 不是 100%

平台：一次全对通常 97%；连续 3 次 ≥90% 才 100%。实测某「示例知识点」：97 → 79（5/6，-18）→ 71（4/6，-8）→ 97 → 97 → 100。低于 90% 会回落并打断连续计数。不要一次 97% 就宣称达标，也不要以为回落是脚本坏了。

### 28. 平台参考答案偶尔与常识相悖

例：部分概念辨析题或记忆型题目，平台参考答案可能与直觉或常见教材表述不完全一致。答题模型应尽量联网核对原题；有「查看作答记录与解析」时以平台答案为准复盘。

### 29. CDP 抓 course-basic 会遇到一条 mimeType 为空的同 URL 响应

`Network.responseReceived` 对同一 URL 可能先来一条 `mimeType: ""` 的响应（预检/中间层），对它 `Network.getResponseBody` 报 `No resource with given identifier found`。v2 `lib.mjs captureResponse` 只接收 `mimeType` 含 json/text 的响应，并在 `Network.loadingFinished` 后取 body。若 `Page.navigate` 同一 URL 不触发请求，可设 `Network.setCacheDisabled`。

### 30. AI 互动室发送要点 img

`document.querySelector('.chat-room-submit').click()` 实测不触发发送（输入框文字仍在、页面无消息）；点 `.chat-room-submit img` 才发送成功。设置输入框要用 `HTMLTextAreaElement.prototype.value` 的原生 setter + `input` 事件，直接赋 `value` 不一定让 Vue 响应。

### 31. 「重新答题」按钮出现「参数为空」

在 `/examPreview/...` 解析页点「重新答题」实测弹提示、未重开。稳妥做法：重新 `zhs-mastery.mjs start` 走 learnPage → 去提升 → 历史 → 去提升。

### 32. 入口登录态会过期

2026-12-21 00:20 实测两个旧 profile（`.edge-cdp` 与 `%USERPROFILE%\.zhs-automation\edge-profile`）都已跳 `login.zhihuishu.com`。用户扫码后恢复；登录态只在独立 profile，不要把用户日常 Edge 的 cookie 复制来用。
