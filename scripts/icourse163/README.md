# 中国大学 MOOC（icourse163.org）适配层 · alpha

> **状态**：已完成首轮基础链路实机校准（课程扫描、SPOC 章节大纲展开、文档打开、1.0x 视频播放、单元测验回填与提交）。其余测验场景、作业互评、讨论、正式考试、MOOC 新 React 前端与长跑尚未全面实测；首次继续使用时仍按下面「首次实测顺序」逐项校准。适配层不尝试登录、不连接其他浏览器、不生成答案或回复、不倍速、不伪造观看时长。

版本：`0.1.0-alpha.1`。运行环境：Windows + PowerShell 7，Node >= 22（本机验证 Node v24.16.0）。仅使用原生 `fetch` + `WebSocket`，**没有 npm 依赖**。

## 1. 文件与职责

| 文件 | 作用 |
|---|---|
| `icourse163.mjs` | 唯一 CLI 入口：`doctor / scan / learn / quiz / exam / discuss / status / report`，参数解析、互斥锁、退出码、流程编排 |
| `lib/cdp.mjs` | 原生 CDP 客户端：`/json/version`、`/json/list` 找 page、连接 WebSocket、`Runtime.evaluate`、新建/关闭自建标签页；不可达时抛 `CDP_UNAVAILABLE` 并给出启动提示 |
| `lib/util.mjs` | 参数/环境变量、原子 JSON 写入、稳定键、时长与倒计时解析、错误类型等纯工具 |
| `lib/store.mjs` | workdir 数据层：`courses.json`、`state.json`、`events.jsonl`、各任务文件路径、互斥锁、课程/任务选择 |
| `lib/page.mjs` | 页面通用操作：登录态启发式探测、可见文本、按钮点击、等待条件、快照 |
| `lib/learn.mjs` | 我的课程扫描、大纲发现/点击、章节分类、1.0x 视频真播到结束、文档访问、作业/互评登记、worker 并发调度 |
| `lib/quiz.mjs` | 单元测验：DOM 抓题、待答/答案 JSON、四题型规范化校验、回填、读回校验、提交与成功文案确认 |
| `lib/exam.mjs` | 考试：进入、抓题、回填、自动复审记录、读回校验通过即交卷、倒计时提醒/可选保底交卷（2026-12-21 新约束：不再人工审核/口令） |
| `lib/discuss.mjs` | 课堂交流区：主题清单、明确计分证据筛选、外部回复原文注入、发表与弱确认、不重复重试 |
| `lib/report.mjs` | `status` 看板、`REPORT.md` 报告；区分“本地证据”与“平台服务端确认” |
| `selftest.mjs` | 离线纯函数/静态自检，12 项；不联网、不连 CDP、不读写 workdir |

平台调研与假设见 [平台参考](../../references/platform-icourse163.md)。本目录不修改根脚本、`SKILL.md` 或配置。

## 2. 开始前

1. 准备一个**独立的镜像 Edge/Chromium**（独立 profile），由用户在该窗口**手动登录一次**中国大学 MOOC，并确认能看到自己的课程。适配层不代登录、不读取日常浏览器。
2. 让镜像实例监听本机调试端口；本适配层默认 `9223`（`--port` 或 `ZHS_PORT` 可改）。**调试端口没有认证**，只在本人可控的本机使用，结束后关闭镜像实例。
3. 运行数据放在 `--workdir`（默认 `ZHS_WORKDIR`，否则当前目录下 `mooc-work`）。里面会含题目、答案、考试复审记录等敏感学习数据，分享日志前先脱敏。
4. 多路播放时所有镜像窗口都要可见、不要最小化/遮挡；`learn` 会检查 `document.visibilityState` 并告警，但窗口置顶/防休眠沿用主 skill 的镜像浏览器运维手段，本适配层不修改系统窗口。

```powershell
$SKILL = '<path-to-course-study-copilot>'
$I = Join-Path $SKILL 'scripts\icourse163'
$W = Join-Path (Get-Location) 'mooc-work'

node "$I\icourse163.mjs" --help
node "$I\icourse163.mjs" doctor --workdir $W --port 9223
node "$I\icourse163.mjs" scan --workdir $W --port 9223
node "$I\icourse163.mjs" learn --workdir $W --port 9223 --dry-run   # 先只发现大纲、看任务表
$env:WORKERS = '4'                                                    # 默认就是 4；允许 1..8
node "$I\icourse163.mjs" learn --workdir $W --port 9223
node "$I\icourse163.mjs" status --workdir $W
node "$I\icourse163.mjs" report --workdir $W
```

`doctor` 检查：Node>=22、`WORKERS` 合法性、CDP 可达、临时检查页的启发式登录态、`courses.json`。CDP 不可达或明确未登录时退出码 1；`uncertain` 只告警不阻断后续尝试。

## 3. 各命令

### 3.1 `scan`：我的课程 → `courses.json`

- 默认打开 `https://www.icourse163.org/`，在页面导航里找「我的课程 / 我的学习」等入口并进入；也可 `--url <我的课程页>` 或设 `ICOURSE_MY_COURSES_URL`。
- 只读取可见 `<a href>` 中形如 `/course/<slug>`、`/learn/<slug>`、`/spoc/...` 的课程链接和卡片文字，生成 `key / title / platform / slug / courseId / tid / url / learnUrl`。不调用私有 RPC。
- `learnUrl` 由公开 `/course/` 形态推断：MOOC → `/learn/<slug>`；SPOC → `/spoc/learn/<slug>`（**SPOC 路径未实测**）。可在 `courses.json` 手动改 `learnUrl`。
- 未登录、被带到公开页、或无法确认进入我的课程时不会把首页推荐课误存为你的课；会报错并提示 `--url`。

### 3.2 `learn`：遍历章节

- `--dry-run`：只发现大纲、写 `outlines/<课程>.json`、把任务登记为 `pending`，打印类型猜测，不打开内容。首次真机先跑它。
- 正式运行：`WORKERS` 默认 **4**、允许 **1..8**（作业明确授权多并发；仍可 `--workers 2` 降并发）。每个 worker 独占自建标签页；临时发现页在结束时关闭。单任务失败/等待不会杀死其他 worker；登录失效会中止队列。
- **视频**：只操作页面真实 `<video>`。每轮断言 `playbackRate = 1`、`defaultPlaybackRate = 1`，`muted = true`（避免多路混音），暂停时调用 `play()`；**从不写 `currentTime`、不倍速、不伪造进度**。到 `ended` 记 `done`，证据 `{ended:true, rate:1, uiDone, ...}`。`uiDone` 只是页面出现“已完成/已学完”的文案启发式；**媒体 ended 不等于平台服务端已计分**。加载超时、长时间无进度、被弹题/验证层暂停会记 `needs-attention`，不代答弹题。多个 `<video>` 时依次播到结束。
- **文档/课件**：点击条目打开后登记 `opened`，记 `done` 仅表示已打开，未核对平台完成状态。
- **测验**：运行时识别到题目/答题按钮 → 走 `quiz` 流程；无外部答案则停在 `waiting-answer`，不阻塞其他任务。
- **讨论**：走 `discuss` 流程；只对计分主题且只在有外部回复原文时发帖，否则 `waiting-content/skipped`。
- **作业/互评**：若抓到纯客观题则复用外部答案流程；否则只登记页面状态、截止时间等到 `homework/<任务>.json`，状态 `needs-review`。**主观作答、互评打分/评语不自动生成**，这是当前覆盖范围的明确缺口。
- 运行时类型由打开后的页面决定：`videoCount>0` 优先，其次看答题/交卷/讨论编辑器/作业/文档信号；都不像的条目（常见于可折叠章节标题）记 `skipped`。

### 3.3 `quiz`：单元测验（外部答案）

```powershell
node "$I\icourse163.mjs" quiz --workdir $W --course 1            # 首次：抓题并生成答案模板
# 由外部填写 $W\answers\<taskId>.answers.json 的 answers 字段
node "$I\icourse163.mjs" quiz --workdir $W --course 1            # 重跑：校验→回填→读回→提交
node "$I\icourse163.mjs" quiz --workdir $W --task <taskId> --no-submit   # 只回填不提交
```

流程：打开测验条目 → 必要时点「开始测验/继续答题」→ 抓题写 `pending-questions/<taskId>.pending.json` → 答案模板写 `answers/<taskId>.answers.json`（只有 `null`）→ 有外部答案才规范化校验 → 回填 → 重新抓取状态读回 → 全部通过后点提交并等待成功/成绩类文案。

答案文件默认写到 `answers/<taskId>.answers.json`；`--answers <文件>` 可改读写路径，模板会写到该路径：

```json
{
  "schema": 1,
  "answers": {
    "q1": "B",
    "q2": ["A", "C"],
    "q3": true,
    "q4": ["第一个空", "第二个空"]
  }
}
```

| 题型 | 接受格式 | 规范化 |
|---|---|---|
| 单选 | 选项字母 `"B"`（也接受选项原文/从 1 起的序号） | 大写字母 |
| 多选 | 字母数组 `["A","C"]`，或 `"A,C"` / `"AC"` | 按页面选项顺序去重 |
| 判断 | `true/false`，也接受 `"对"/"错"`、`"正确"/"错误"`、`"√"/"×"`、`"T"/"F"` | boolean，再映射到“正确/错误”类选项 |
| 填空 | 字符串（一个空）或字符串数组（按空顺序，数量必须等于页面输入框数） | 去首尾空白后的字符串数组 |

也接受 `[{ "id":"q1", "answer":"B" }]`。`answers` 里多余题号仅告警。

**不提交的情况**：未识别题目/题型 unknown（含简答/论述）；答案缺失、非法、空值、多选为空、填空数量不符；回填后读回不一致；找不到可见提交按钮；点击后无成功/成绩/结果页确认。自绘选项没有 `checked/aria-selected/selected/active` 等状态时读回为“未知”，默认拒绝提交；只有显式 `--allow-unverified`（或 `ICOURSE_ALLOW_UNVERIFIED=1`）且其余已知项全通过才继续，真实站点是否接受点击仍需实测。提交结果只按页面文案启发式确认，不保证平台已记分。

### 3.4 `exam`：做完 → 自动复审 → 确认无误即交卷（2026-12-21 新约束）

考试答案同样**必须外部提供**，适配层不生成答案。默认路径 `answers/exam-<examKey>.answers.json`，格式同 quiz（`--exam-answers` 可覆盖）。流程：

1. `exam --workdir $W [--task <examKey>]`：发现考试条目 → 尝试进入 → 抓题 → 无答案则写模板并停 `waiting-answer`；有合法答案则回填并逐题读回校验 → 写：
   - `exams/<examKey>.exam.json`：完整机器可读记录（题目、外部答案、回填检查、状态、提交证据）；
   - `exams/<examKey>.review.md`：**自动复审记录**（题号、题型、题干、选项、外部答案、读回校验、交卷时间/证据）。
2. 回填校验全部通过后状态为 `review-passed`，**直接点最终交卷并处理确认弹层、等待结果文案**，成功后状态 `submitted` 并写 `submitEvidence`。不再生成/校验确认口令，也不等用户回复「提交」；旧参数 `--confirm` 已废弃、可省略。
3. 模型层交卷前仍必须独立复查整卷（漏选/多选、单选判断错位、反向题），对疑题再联网核对；脚本读回校验只保证填的与答案文件一致，不保证学科正确。
4. 恢复入口：`exam --workdir $W --submit <examKey>`。用于旧状态 `awaiting-confirmation`、`review-passed` 或提交未确认的答卷：重新定位页面、按答案再次回填并逐题读回校验，通过后直接交卷；不再要求 `--confirm <口令>`。`--no-submit` 可调试为只填并复审不交卷。
5. 监视模式 `exam --workdir $W --watch <examKey>` 仅作恢复/倒计时辅助，不再读取确认口令文件；优先直接运行 `--submit <examKey>` 完成复审交卷。

倒计时阈值（参数或环境变量）：

| 参数 | 环境变量 | 默认 | 含义 |
|---|---|---:|---|
| `--warn-seconds` | `EXAM_WARN_SECONDS` | 600 | 首次降到该剩余秒数时打印提醒并写审计/状态 |
| `--fallback-submit-seconds` | `EXAM_FALLBACK_SECONDS` | 60 | 保底阈值；只有显式启用自动交卷才在此刻交卷 |
| `--exam-poll-ms` | `EXAM_POLL_MS` | 3000 | watch 轮询间隔（最小 250ms） |
| `--watch-timeout-sec` | `EXAM_WATCH_TIMEOUT_SEC` | 1800 | 本地 watch 最长等待；到了只退出监视，不交卷、保留复审记录 |
| `--auto-submit-on-timeout` | `EXAM_AUTO_SUBMIT_ON_TIMEOUT=1` | **关闭** | 显式武装“到保底阈值自动交卷” |

**关于 60 秒保底**：新约束下正常路径已在复审通过后立即交卷，不依赖倒计时。`--watch` 仍保留可选的 `--auto-submit-on-timeout`：显式开启后到保底阈值才调用交卷；未开启则只提醒并应恢复运行 `exam --submit <examKey>`。倒计时只从页面可见文本中带“剩余/倒计时/距结束”等语境解析，解析不到只告警、不猜；时钟以页面文本为准。

提交前若页面已呈提交后状态，不重复点击；点击后 18 秒内无成功/成绩/结果页证据则记 `submit-unconfirmed` / `needs-attention`，不宣称已提交，请立即人工看页面，不要盲目重跑。

### 3.5 `discuss`：课堂交流区（只计分、只外部原文）

```powershell
node "$I\icourse163.mjs" discuss --workdir $W --scan-only     # 只盘点主题与计分证据
# 把回复原文填入 $W\replies.json（或 --replies <文件>），脚本不生成任何文案
node "$I\icourse163.mjs" discuss --workdir $W
```

主题清单写 `discussions/<课程key>.topics.json`；模板 `replies.template.json`。外部回复文件接受：

```json
{
  "replies": {
    "topic-0123456789ab": "外部已经写好的回复原文",
    "也可以直接用主题标题": "另一条外部原文",
    "https://www.icourse163.org/...": "按 URL 匹配"
  }
}
```

或数组 `[{ "key": "...", "title": "...", "url": "...", "content": "外部原文" }]`。空字符串/空白不算内容，不发帖；超 10000 字符拒绝。

**计分准入**：只认主题卡片/详情文本里的明确证据，如“计分”“计入成绩/总分/考核”“回复可得 N 分”“分值：N 分”“本话题计分”等；出现“不计分 / 不计入 / 不参与计分 / 无分 / 0 分”等否定则不算。普通“回复 12 条”“请大家参与讨论”不认。找不到明确证据时整项 `skipped`，不会因为提供了回复文本就发。启发式可能漏掉真实计分主题（表现为 skipped），也可能误认文案；首次务必先 `--scan-only` 人工核对清单的 `scoreEvidence`。详情页出现“不计分”会中止该主题。

发帖：需要时点“回复/参与讨论”触发器 → 找可见 `textarea/contenteditable/回复输入框` → 注入外部原文并读回比对 → 只点编辑器最近容器的“发表回复/发表/发布/提交回复/发送/回复”按钮 → 等待“发表成功/回复成功”等提示或“编辑器清空且正文出现”。已点击但证据不足记 `posted-unverified`，**不自动重试**，避免重复发帖；本地状态记 `posted` 的主题重跑会跳过，但清空 workdir/换机器无法防重。若页面已有完全相同正文则不重复发。

### 3.6 `status` / `report`

`status [--json]` 只读；`report [--json]` 写 `REPORT.md` 并输出汇总。状态含 `done / error / skipped / needs-attention / needs-review / waiting-answer / waiting-content / filled-not-submitted / review-passed / awaiting-confirmation / submitted / posted-unverified / submit-unconfirmed` 等（`awaiting-confirmation` 仅兼容旧记录，恢复用）。`done` 仅代表本地证据，报告逐项注明证据口径。

## 4. workdir 产物

| 路径 | 内容 |
|---|---|
| `courses.json` | 扫描到的课程、平台、推断的 `learnUrl` |
| `state.json` / `events.jsonl` / `icourse163.log` | 任务状态、审计事件、文本日志（可能含课程标题/题目，注意脱敏） |
| `outlines/<课程key>.json`、`*.error.json` | 大纲原始条目、分类猜测、发现失败诊断 |
| `pending-questions/<taskId>.pending.json` | 抓到的题目（题干/选项/题型/警告），**待人工核对** |
| `answers/<taskId>.answers.json` | 外部答案（模板只有 `null`） |
| `quizzes/<taskId>.result.json` | 测验提交后的本地证据与回填检查 |
| `answers/exam-<examKey>.answers.json` | 外部考试答案（模板只有 `null`） |
| `exams/<examKey>.exam.json` / `.review.md` / `.review.json` | 考试机器记录 / 自动复审与交卷记录 / 纯题目清单 |
| `confirm/<examKey>.confirm` | 旧版口令文件，已废弃不再读取 |
| `homework/<taskId>.json` | 作业/互评页面状态、截止时间、正文摘要 |
| `discussions/<课程key>.topics.json`、`replies.template.json` | 讨论主题清单、计分证据、发帖状态；外部回复模板 |
| `REPORT.md` | 中文运行报告 |

`outlines/`、`quizzes/` 等子目录由原子写入自动创建。

## 5. 选择器覆盖与调参

登录后 DOM 未实测，代码内选择器是**可替换的启发式**。真实页面与假设不符时优先用覆盖，而不是盲目放宽匹配：

| 用途 | 参数 / 环境变量 | 默认假设 |
|---|---|---|
| 我的课程 URL | `--url` / `ICOURSE_MY_COURSES_URL` | 官网导航进入；或显式 URL |
| 大纲一行条目 | `--outline-selector` / `ICOURSE_OUTLINE_SELECTOR` | 左半屏、非页头、class 含 item/node/chapter/section/unit/lesson/knowledge/leaf/tree 的可见可点击元素，保留最内层 |
| 一道题的容器 | `--question-selector` / `ICOURSE_QUESTION_SELECTOR` | class 含 question/subject/timu/exam-item/quiz-item/… 且含选项/输入控件；或由原生 input 推断最近容器 |
| 讨论主题卡片 | `--topic-selector` / `ICOURSE_TOPIC_SELECTOR` | class 含 topic-item/thread-item/discuss-item/post-item/…；其次相关链接；单主题详情页由编辑器向上找范围 |
| 视频轮询/超时 | `VIDEO_POLL_MS=5000`、`VIDEO_TIMEOUT_MIN=240`、`VIDEO_LOAD_TIMEOUT_MS=45000`、`VIDEO_STALL_MS=60000` | 真实 `<video>`，无 iframe 穿透 |
| 未确认自绘选项 | `--allow-unverified` / `ICOURSE_ALLOW_UNVERIFIED=1` | 默认关闭；仅在 `hasUnknown` 且已知项全通过时放行 |

题目容器识别顺序：可见且含控件（原生 radio/checkbox、文本框、或 ≥2 个自绘 option 类节点）的候选 → 剔除包住其他候选的外层 → 若仍无则从原生 input 推断最近 `li/fieldset/[class*=item]/…`。题干 = 容器文本去掉选项文本；题型先看“单选/多选/判断/填空”字样，其次看原生 input 类型或两个互斥判断选项。自绘结构、题干与选项同层、跨题共享容器等都可能抓错，**pending 必须核对**。

## 6. 已验证 / 未验证清单

### 已验证（2026-12-21，本机）

- 全部 `.mjs` 文件 `node --check` 通过（含本自检）。
- `node icourse163.mjs --help` 正常退出 0，列出全部命令/参数/边界。
- `node selftest.mjs`：12 项离线自检通过——参数解析、倒计时/中文数字、内容分类、课程 URL 解析、四题型答案校验与拒绝路径、计分证据正反例、外部回复映射、考试阈值/复审记录/结果页判断、稳定键/选课、空 workdir 只读报告。
- 无 CDP（端口 65534）：`doctor` 与 `scan` 退出码 1，明确报 `CDP_UNAVAILABLE`、端口、原因、如何准备镜像浏览器；`status` 对不存在 workdir 只读退出 0，不创建文件。
- 只读联网取证：icourse163 首页、公开课程页可访问；公开页字段/模块名/未登录跳转见平台参考。

### 未验证（没有登录态与真实课程数据，不能宣称可用）

- 原生 CDP 与真实 Edge 镜像的附加、新建窗口、关闭自建标签页；多窗口下 `visibilityState` 是否保持可见。
- 登录态 DOM/cookie 名称启发式；`scan` 从首页/我的课程进入并正确识别卡片标题。
- 大纲启发式在真实学习页能否找到完整、稳定、可点击的章节条目；折叠章节、SPOC 不同前端、页面刷新后的索引变化。
- `<video>` 是否直接位于顶层 DOM、是否被自定义播放器/iframe 包裹；平台心跳是否把 `ended` 计为完成；多路真实播放节流、弹题/验证层检测。
- 文档/课件的真实打开方式及平台是否计完成。
- 抓题对真实单元测验/作业的覆盖（原生表单、自绘选项、题干/选项混排、多空填空、题型标题只在分组外层等）；自绘选中状态读回；所有提交/确认弹层文案；页面成功文案是否可靠。
- 考试入口、诚信承诺弹层、题型/倒计时真实文案、最终交卷按钮与二次确认；新开标签页重新回填能否恢复未提交答卷；watch 跨进程时页面是否仍在原状态；平台自动交卷行为；`submit-unconfirmed` 后人工处置。
- 讨论列表/详情真实 DOM、触发器/富文本编辑器/发表按钮；明确计分标记的真实写法；发表成功提示或清空行为；重复发帖防护仅本地状态。
- 单元作业主观题、学生互评的自动作答/评分/评语——**未实现自动化，只做登记**；作业客观题复用 quiz 流程也未实测。
- SPOC 的登录绑定、路由（`/spoc/learn/` 是推断）、DOM 与评分差异；任何真实成绩/进度写入。

## 7. 已知限制与风险

- **只操作顶层 DOM**。页面内容若在跨域 iframe、Shadow DOM 封闭根、canvas 播放器或强混淆 class 中，当前启发式找不到；需要真机 DOM 样本后补专用适配器或 frame 执行上下文。
- **不直接调用私有 RPC**。公开首页 bundle 可见 `/web/j/...rpc`、`csrfKey` 等线索，但参数、签名、重放风险未知；所有动作都走可见 DOM 点击/输入。没有验证码/反爬/风控绕过。
- **证据口径保守**。`done` 不等于平台已计分/已通过；`posted-unverified`、`submit-unconfirmed`、`needs-attention` 需人工查看。没有把“调用过 click()”写成成功。
- **外部内容是硬要求**。测验/考试答案来自答案文件，讨论回复来自 replies 文件；缺内容只等待，不调用模型编造。答案文件正确性由提供者负责。
- **考试改为自动交卷（2026-12-21 用户新约束）**。回填后逐题读回校验全部通过即直接交卷，不再等人工审核/口令；脚本读回只保证“填的与答案文件一致”，不保证答案本身正确，模型层必须在交卷前独立复审。旧口令机制已废弃；超时自动交卷仍需显式武装，未武装时只提醒。
- **幂等性有限**。重跑按 `state.json` 跳过已完成；若状态丢失、页面已提交但文案未被识别、或主题已回复但本地没记上，可能重复操作。对 `posted-unverified` / `submit-unconfirmed` 先人工核对，不盲目重跑。
- **答案/题目隐私**。workdir 的 pending、answers、exams、日志均可能含课程内容与个人信息；不要提交到公开仓库或直接贴出原始日志。
- **合规**：仅用于本人已授权账号，遵守课程与平台规则；成绩、考试、互评由本人确认并承担结果。适配层按作业要求正常 1.0x 播放、只对计分主题用外部原文，不绕过身份验证或计分机制。

## 8. 首次实测顺序（建议）

1. 用户手动登录镜像浏览器 → `doctor`：确认 CDP、登录态（若 uncertain 记录证据）、窗口 visibility。
2. `scan`：人工看 `courses.json` 是否恰好是本人课程、标题/平台/tid/learnUrl 是否正确；SPOC 可先手改 learnUrl。
3. 任选一门 `learn --dry-run --course <key>`：看 `outlines/*.json` 是否覆盖所有章节与类型；不对就打开真实页面检查一行条目的 CSS，用 `--outline-selector` 重跑。
4. 先用一门只有少量视频的课程/一个学习单元，以 `--workers 1` 运行，核对页面真实播放、`playbackRate===1`、结束时 UI 是否显示完成、状态 `evidence`；再逐步加到 4/8 并观察窗口可见性与平台进度。
5. 用一门低风险测验先跑 `quiz` 到 `waiting-answer`：核对 pending 的题干/选项/题型；填外部答案后先 `--no-submit` 看回填与校验；最后再验证提交。
6. `discuss --scan-only` 核对主题/计分证据，再用一条外部原文测试；检查 `posted`/`posted-unverified`。
7. 考试先用样题/未开始考试核对抓题、回填和读回校验；新约束下真实考试走 `exam` → 自动复审 → 确认无误即交卷。正式依赖前应在可承受的考试/样题上验证最终交卷按钮、确认弹层和结果文案；旧记录恢复用 `exam --submit <examKey>`（无需口令）。
8. 记录实际 DOM 片段、class、文案和失败状态，再回填到 `lib/*.mjs` 的专用选择器并补实测记录；目前任何真实站点成功都不能从离线自检推断。
