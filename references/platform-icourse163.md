# 中国大学 MOOC（icourse163.org）平台结构与适配笔记

> 适用适配层：`scripts/icourse163/`（alpha，`0.1.0-alpha.1`）。  
> **证据等级**：本文区分「公开只读可确认」「通用平台认知/待实测」「适配层实现假设」。当前没有 icourse163 登录态与真实课程数据，**登录后的 DOM、提交结果、SPOC 前端均未实测**；公开页看到的结构也不能直接当作学习页结构。

## 1. 平台与账号入口

- 中国大学 MOOC 是网易与高教社合作的慕课平台，主站 `https://www.icourse163.org/`。账号登录由网易通行证体系承载；适配层只复用用户手动登录后的镜像浏览器 cookie，不实现登录、扫码、验证码或密码处理。
- 同一账号可能同时有开放课程（MOOC）和学校专有课程（SPOC）。个人课程列表的入口可能由前端导航/单页路由呈现；公开抓取无法确认登录后的“我的课程”最终 URL，因此 `scan` 默认从官网可见导航进入，支持 `--url` / `ICOURSE_MY_COURSES_URL` 显式指定。
- 公开探测（2026-12-21，只读 `Invoke-WebRequest`，未携带登录态）：
  - `GET https://www.icourse163.org/` → HTTP 200，HTML 约 70 KB，加载 `//mc.stu.126.net/pub/s/pt_web_index.web_044374ed564143ce7c3266e1310432e7.js`、`//mc.stu.126.net/rc/bootstraps/main/bootstrap.js?...`、`core_...js` 等。
  - 首页 HTML 内嵌大量前端模块清单，能读到 `learn/index/desktop/modules/learn/content.html`、`learn/index/desktop/modules/learn/exam.html`、`.../homework.html`、`.../forum.html`、`.../efficientExamine.html`、`.../newExamAgreement.html` 以及 `home/desktop/components/learningPlan/...` 等模块名。**只证明前端存在这些功能域，不证明其 DOM/路由/计分规则。**
  - 首页公开 bundle `pt_web_index...js` 含 `/web/j/...rpc`、`csrfKey` 等字样，可确认的部分 RPC 名称如 `MocSchoolBean.memberVerify.rpc`、`recommendRPCBean.getMaxWeightAdvertisementToWeb.rpc`、`indexBeanV3.getCertificationTestResult.rpc`、`channelBean.listChannelCategoryDetail.rpc`。**没有确认“我的课程/答题/提交”的接口、参数、签名或幂等性；适配层不调用私有 RPC。**

## 2. 成绩构成：一般模型与口径

具体比例、计分项、截止时间、取整/容错完全由每门课（SPOC 还常由开课学校）在课程公告、评分标准、学习页进度/成绩规则里设定，**没有全平台统一百分比，适配层不硬编码任何权重**。常见构成如下：

| 模块 | 通常怎样计分 | 适配层做什么 | 证据/边界 |
|---|---|---|---|
| 视频学习 | 按有效观看行为/进度计分；常有“观看达某比例才算完成”、防挂机、弹题、窗口可见性/心跳要求 | 真实 `<video>` 以 1.0x 播放到 `ended`；记录媒体证据与页面是否出现完成文案 | 不倍速、不跳播、不伪造时长；`ended` 不一定等于服务端已计分，需真机对照学习进度 |
| 单元测验 | 每单元客观题（单选/多选/判断/填空常见），可能有次数、时限、截止后不计分、取最高/末次等规则 | 抓题→外部答案→规范化→回填读回→提交→成功文案确认；缺答案/校验失败不交 | 题型与规则按课程；可能含简答/论述，此时适配层不自动作答 |
| 单元作业 | 主观题/附件/互评。学生互评通常要求提交后按分配评阅同伴若干份，有的还要求自评/被评；评分可能是同伴均分、去极值、教师复核等 | 发现、登记页面状态/截止时间/标记；纯客观题可复用外部答案流程；**主观作答与互评打分/评语未自动化** | 互评开放/截止时间、分配数量、评分细则因课而异；不能凭空生成评价内容 |
| 课堂交流区讨论 | 部分课程对指定主题回复计分（可能按条数/质量/被赞），普通讨论不计分；可能有有效期 | 只对页面有明确计分证据的主题，用外部提供的回复原文发帖；否则跳过/等待 | “计分主题”的真实标签未知；不能把“讨论区所有主题”都当作计分，也不能保证外部回复符合课程要求 |
| 考试 | 限时（页面倒计时），可能需承诺/人脸/摄像头等；提交后出成绩或待批；错过可能补考/缓考规则 | 抓题、外部答案回填、逐题读回校验、写自动复审记录、确认无误即直接交卷；可配置提醒/显式启用的保底交卷 | 2026-12-21 用户新约束：不再人工审核/不再要口令；真实考试 DOM、倒计时文案、自动交卷行为未实测；遇人脸/摄像头/强监考仍暂停 |

其他可能影响总评但不在本适配层自动范围内的项：单元测试以外的客观练习、富文本作业附件、互评质量、讨论被点赞/被精选、线下/实验/实践、证书/认证考试等。适配层的 `done` 只是本地证据，不是成绩单。

## 3. MOOC 与 SPOC 的区别（适配视角）

| 维度 | MOOC | SPOC |
|---|---|---|
| 选课 | 开放注册，个人课程列表可见公开课 | 学校/教师组织的专有班，常需学校绑定、邀请码、统一导入或校内选课；未必在公开搜索可见 |
| 前端入口 | 公开可确认 `https://www.icourse163.org/course/<school-slug>-<courseId>`；学习入口由 `/learn/<slug>`（未登录会跳回公开页） | 预期位于 `/spoc/...` 路径。`scan` 识别链接中的 `/spoc/course|learn/` 并推断学习地址 `/spoc/learn/<slug>`，**该路由未实测**；实际可能不同，可在 `courses.json` 改 `learnUrl` |
| 课程内容 | 常见视频、测验、作业、讨论、考试 | 可能复用同一套组件，也可能有独立教学模块、校本资源、直播/见面课或不同版本前端 |
| 计分与时间 | 按课程公开规则 | 权重、截止时间、互评要求、是否计入校内成绩由开课学校设定，变化更大 |
| 适配层策略 | 公开页线索+通用启发式 | 路由/平台字段可识别，DOM 与业务规则**没有专门验证**；先用 `doctor/scan/learn --dry-run` 人工核对，再按真实 DOM 覆盖选择器 |

本次只读探测 `https://www.icourse163.org/spoc/course/BIT-1001870001` 返回与首页同样大小的公开页面（约 70 KB），不能作为有效 SPOC 页面样本；不要据此断言 SPOC 路由一定如此。

## 4. DOM / 静态资源 / 网络线索

### 4.1 公开可确认

对 `https://www.icourse163.org/course/BIT-1001870001`（Python 网络爬虫与信息提取公开介绍页）的只读结果：

- HTTP 200，HTML 约 135 KB；含公开全局对象 `window.courseDto`，可读到 `name`、`id`（如 `"1001870001"`）、`videoId`、`shortName`、`channel`、`mode`、`efficientCourse`、`studyMode` 等字段；另有 `window.chiefLector`、`window.schoolDto`、`window.termInfoList`（每期 `id / courseId / startTime / endTime / text / onDemand / certified` 等）。这是**公开课程介绍页**的数据，不是登录后学习页/题目/成绩数据。
- 页面类名可见 `course-header-wrapper`、`course-title`、`course-rating-row`、`course-heading-intro`、`j-course-outline`、`courseKnowledgeGraph` 等，属于公开介绍页样式，适配层没有把它们当作学习页选择器。
- `GET /learn/BIT-1001870001?tid=1001871001` 无登录态返回 **302 → `https://www.icourse163.org/course/BIT-1001870001?tid=1001871001`**。可作为“被带到公开页≈无有效学习会话”的辅助信号。
- 猜测的 `GET /member/index.htm` 无登录态返回 404；因此适配层没有把该地址硬编码为默认我的课程入口。
- 首页 HTML 加载的公开 JS 资源主要在 `mc.stu.126.net`（bootstrap、`pt_web_index.web_*.js`、`core_*.js` 等）；公开课程页还引用 `pt_web_course_intro_*.js`、`VIDEOPLAYER_*.js`、`videoAesUtilsMin_*.js` 等。只确认了资源存在，未逆向其加密/签名逻辑。

### 4.2 适配层选择器与假设（全部未在登录页实测）

| 区域 | 实现位置 | 当前策略 | 可能失败点 / 覆盖方式 |
|---|---|---|---|
| 登录态 | `lib/page.mjs: probeLogin` | 可见登录/密码表单/登录路径 → `logged-out`；可见退出/我的课程入口，或疑似登录 cookie 名且无登录入口 → `likely-logged-in`；否则 `uncertain`。cookie 只数名称不读值 | 登录入口可能是图标/下拉/阴影 DOM；cookie 名会变；只作启发式，`doctor` 明示未实测 |
| 我的课程 | `lib/learn.mjs: scanCoursesInPage` | 可见 `a[href]` 含 `/course|learn|/spoc/...`；标题取链接文字/`title`/最近卡片文本；从首页导航点“我的课程/我的学习”等 | 卡片可能是自绘 div 而非 anchor；标题可能取到进度文字；需 `--url` 或后续改为真机选择器 |
| 章节大纲 | `lib/learn.mjs: pageOutlineOp` | 左半屏、非页头页脚、文本 2–180 字、class 含 item/node/chapter/section/unit/lesson/knowledge/leaf/tree 等，去重并剔除外层容器；按条目文本+链接匹配点击 | 真实 class 可能完全不同、折叠章节/虚拟列表/iframe；用 `--outline-selector` 指定每一行；`outlines/*.error.json` 有页面快照 |
| 视频 | `lib/learn.mjs: videoOp/playVideoToEnd` | 顶层 `document.querySelectorAll('video')`；`playbackRate=defaultPlaybackRate=1`、静音、暂停则 `play()`；到 `ended`；弹层文案启发式 | 自绘播放器/iframe/DRM/多段 m3u8 可能是多个 video 或 canvas；后台节流；弹题不代答 |
| 题目 | `lib/quiz.mjs: pageQuizOp` | 一题容器含原生 radio/checkbox/text/textarea/contenteditable，或 ≥2 个 class/role 像 option/choice 的可见节点；题型看文字/控件；题干去选项文本 | 真实题目组件结构未知；选项/题干可能混排、富文本、图片选项、iframe；用 `--question-selector`，先人工核对 pending |
| 回填 | 同上 `op:'fill'` | 原生 input 用 `click()`；文本框用原型 value setter + `input/change`；contenteditable 用焦点/文本事件；重新抓取检查 `checked/aria-selected/class 选中态/value` | Vue/React 自绘组件可能需要更真实键盘事件；状态类名可能不同；未知状态默认不提交 |
| 考试 | `lib/exam.mjs` | 开始按钮文案、可见对话框内“同意”复选框、抓题/回填复用 quiz；最终按钮“交卷/提交试卷/结束考试”等+弹层确认；倒计时从可见文本解析 | 入口/承诺/交卷/二次确认/结果页文案未知；真实考试可能禁止复制/切屏，自动化可能触发风控，必须先实测 |
| 讨论 | `lib/discuss.mjs: pageDiscussOp` | 主题卡片 class/相关 anchor/单主题编辑器向上找范围；计分只认明确正例并排除否定词；回复触发器/编辑器/发表按钮/成功提示启发式 | 真实主题结构/计分标记/富文本编辑器未知；无法确认发帖时只记 unverified、不重试 |
| 作业/互评 | `lib/learn.mjs: processHomeworkOnPage` | 若抓到纯客观题复用 quiz；否则记录页面状态词（未提交/已提交/待互评/已截止等）与截止文案 | 主观作业、互评列表/评分控件未自动化；只是状态登记，不能算全流程覆盖 |

### 4.3 适配层数据流（供主 skill 整合）

```
doctor ──► CDP / 登录启发式 / workdir
scan   ──► courses.json { key,title,platform,slug,courseId,tid,url,learnUrl }
learn  ──► outlines/<course>.json → tasks → workers(默认4,≤8)
             ├─ video   → 真实播放到 ended（1.0x）→ state evidence
             ├─ document→ 已打开
             ├─ quiz    → pending-questions/<task>.pending.json + answers/<task>.answers.json
             │             外部填写 → 校验/回填/读回 → 提交 → quizzes/<task>.result.json
             ├─ homework→ 客观题复用 quiz；否则 homework/<task>.json（needs-review）
             ├─ discuss → discussions/<course>.topics.json + 外部 replies → 仅计分主题发帖
             └─ exam    → answers/exam-<id>.answers.json → exams/<id>.review.md + .exam.json
                            → awaiting-confirmation（不提交）
                            → exam --watch <id> / exam --submit <id> --confirm <口令>
status / report ──► 只读 state / REPORT.md
```

模块可被主 agent 的后续统一调度器调用，也可直接作为独立 CLI 使用。若整合到大模型答题流程：本适配层**只负责 DOM 抓题、待答/答案文件协议、回填校验与提交门禁**，不包含模型推理/联网搜索；模型输出应由上层写成外部 `answers` / `replies` 文件，并保留人工复核/来源记录，不应绕过适配层的校验门禁。

## 5. 风险与待实测项

### 5.1 学习行为与平台风控

- **窗口可见性**：v1 智慧树踩坑已说明页面 hidden 会节流视频/心跳。中国大学 MOOC 是否同样处理未实测；适配层每轮读 `document.visibilityState`，不可见时告警并记录 `hiddenWarned`，进度停滞超时转 `needs-attention`。多并发窗口需全部可见且不最小化/不被遮挡，必要时复用主 skill 的窗口置顶/防休眠运维，不要依赖纯后台标签。
- **真实播放而非伪造**：仅调用媒体元素的正常 `play()`、固定 1.0x，不直接改 `currentTime`、不发假心跳、不调用计分接口。若平台使用自定义加密播放器/DRM/iframe，需真机评估，不能靠绕过控制。
- **弹题/验证/反挂机**：只在视频探针中检测常见可见弹层文案并暂停处理；不会自动答题或关闭验证。检测不到的风险由真机首测覆盖。
- **并发授权**：作业明确授权多并发视频、1.0x、`WORKERS` 默认 4 上限 8；这是适配层默认值，不是对所有课程的通用建议。平台可能限制同账号多会话/风控，先单路验证再增加。

### 5.2 测验、作业、讨论、考试

- **抓题正确性**：题型误判比不答题更危险（例如多选被当单选）。适配层对未知题型拒绝作答；对自绘选中状态未知默认不提交；仍必须用真实 pending 文件人工核对。
- **答案来源**：测验/考试答案完全外部；本适配层不推理不联网搜索。上层若接入模型/搜索，需自行保留答案来源与置信度，适配层只做格式和完整性校验，不能保证答案正确。
- **提交确认**：成功文案、成绩页、确认弹层都可能变化；只按文案启发式。`needs-attention` / `posted-unverified` / `submit-unconfirmed` 要人工看页面，不盲目重复提交。
- **考试自动交卷（新约束）**：正常路径在回填读回全部通过后立即交卷，不再等用户确认；`--auto-submit-on-timeout` / `EXAM_AUTO_SUBMIT_ON_TIMEOUT=1` 只控制 watch 模式的 60 秒保底，默认关闭、到阈值只提醒并应恢复运行 `exam --submit <examKey>`。倒计时靠页面可见文本解析；解析失败不会猜。平台本身到 0 的行为未知，watch 会先检查是否已出现结果/成绩/已交卷状态，避免重复点击。
- **自动复审记录（新约束）**：旧版确认口令已废弃，不再生成或校验。回填后逐题读回校验通过即自动交卷；`review-passed` 表示校验通过但交卷未完成（恢复用 `exam --submit <examKey>`），`needs-review` 表示读回不一致、拒绝交卷。`submit-unconfirmed` 表示已点击但结果文案未确认，需查看页面，不要盲目重复交卷。
- **互评边界**：学生互评可能要求对其他学生作业给分数/评语，属于主观评价；当前只登记，不生成。若以后要自动化，必须由用户明确提供评价规则/文本与授权范围，并单独实测，不能把“作业”一概当作客观题提交。
- **讨论计分误判**：只认明确正例且排除否定；真实课程可能用图标/徽章/规则页而非主题文案，会漏（skipped）。也可能某条文案被误认；首次 `--scan-only` 人工看 `scoreEvidence`，宁可不发。
- **幂等/隐私**：本地 state 防重，换 workdir/丢状态不保证；题目、答案、考试记录、日志均为敏感数据，注意访问控制与脱敏。

### 5.3 真机实测清单（按优先级）

1. **环境**：镜像 Edge/Chromium 独立 profile 手动登录 → `doctor`；记录真实可见的登录/退出入口、cookie 名称与 visibility。
2. **扫描**：实际“我的课程”URL、卡片 DOM/标题、MOOC/SPOC 链接；确认 `courses.json` 每项 `learnUrl`。
3. **大纲**：`learn --dry-run` 对照页面所有章节，记录一行条目 CSS；验证折叠展开、SPOC、滚动懒加载、多课程切换。
4. **视频单路**：实际 `<video>` 是否顶层、1.0x、真实播放完成后的 UI/平台进度；记录弹层/心跳；再测 4 路/8 路可见性。
5. **文档**：课件/PDF/PPT 打开方式、iframe、是否计入进度。
6. **测验**：每种题型各一题的真实 DOM；核对 pending；原生与自绘选项；提交/二次确认/结果页；错误答案文件的拒绝路径。
7. **讨论**：主题列表/详情/编辑器/发表按钮/成功提示；真实计分标记；unverified 处理；重复发帖检测。
8. **作业/互评**：真实作业类型、互评分配/评分控件/截止状态；决定是否扩展外部评语协议或保持人工。
9. **考试**：用样题/非正式考试验证入口、承诺、抓题、回填、逐题读回校验、自动复审记录、最终交卷按钮/确认弹层/结果文案、倒计时解析；新约束下不再人工审核，但正式依赖前必须验证真实提交链路。模型层交卷前独立复审整卷，确认无误后直接交卷。
10. **回写文档**：把确认过的 DOM/文案/结果写回 `references/platform-icourse163.md` 与 `scripts/icourse163/README.md`，把状态从“未实测”改为具体实测记录；在此之前任何“全自动可用”的表述都不成立。

## 6. 公开来源（只读参考）

- 中国大学 MOOC 首页：https://www.icourse163.org/
- 公开课程介绍页示例：https://www.icourse163.org/course/BIT-1001870001
- 公开首页加载脚本示例：https://mc.stu.126.net/pub/s/pt_web_index.web_044374ed564143ce7c3266e1310432e7.js

以上 URL 为本次只读探测实际访问的公开地址；未使用账号、未提交表单、未调用登录接口。平台前端随时可能更新，公开 bundle 文件名带内容哈希会变化，本文只记录 2026-12-21 的观察。
