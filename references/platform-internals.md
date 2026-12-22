# 平台结构与计分机制

针对智慧树**新形态课程**平台（`ai-smart-course-student-pro.zhihuishu.com`），2026-09 实测。

## URL 结构

| 页面 | URL |
|---|---|
| 我的空间（课程列表） | `/mySpace` |
| 知识点学习面板（课程目录 + 进度） | `/singleCourse/knowledgeStudy/{courseId}/{catalogId}` |
| 单知识点学习页 | `/learnPage/{courseId}/{knowledgeId}/{catalogId}?catalogActiveTab=personal` |
| 任务·作业·考试 | `/singleCourse/taskAndExam/{courseId}/{catalogId}` |
| 课后复习 | `/singleCourse/afterClassReview/{courseId}/{catalogId}` |
| 课件资料 | `/singleCourse/courseware/{courseId}/{catalogId}` |
| 话题讨论（列表） | `/topicPage/{courseId}/{catalogId}/{topicId}` |

登录域：`login.zhihuishu.com`（未登录时所有页面 302 到此）。视频 CDN：`wsvideo.zhihuishu.com`。

## 关键 DOM 选择器

| 元素 | 选择器 | 说明 |
|---|---|---|
| 课程目录中的知识点 | `[knowledgeid]` / `#knowledgeId-{id}` | 属性 `knowledgeid` 即知识点 ID；内部 `.item-title` 带 `title` 属性 |
| 知识点进度文本 | 节点内 `学习进度 (\d+)%` | **服务端进度**，复核只信它 |
| 资源卡片 | `.basic-info-video-card-container` | 教材/PPT/视频同构；含 `.icon-box.book/.other/.video` 区分类型 |
| 资源分组 | `.resources-section` | 组头文本含「必学资源」/「选学资源」——用它判断是否计分 |
| 划选片段 | `.segment-btn` | 形如 `00:00:00 - 00:05:43`；**只在资源抽屉打开时存在** |
| 资源抽屉 | `.el-drawer.drawer-preview` / `.el-drawer.big-laywer` | 关闭按钮 `.el-drawer__close-btn` |
| 视频元素 | `video` | 点开视频卡后创建；播放器自动 seek 到片段起点 |

技术栈：Vue 3 + Element Plus；卡片与目录行都是**无 role 的自绘 div**，因此必须用 CDP `Runtime.evaluate` 点。

## 计分机制（实测结论）

### 学习进度

```
学习进度 = 已完成必学资源数 / 必学资源总数
```

- 一个知识点可能有 **1–3 个必学视频** + 若干图文（实测「人际沟通」有 3 个必学视频共 42 分钟）
- **选学资源不计入**（实测：选学全部未完成时知识点仍可达 100%）
- 图文资源：**点开预览即视为 100%**
- 视频资源：播放**超过划选片段的 80%** 记为完成；本技能播到 ~97% 留安全余量
- 有极少数知识点**没有任何必学资源**（进度恒为 0%），runner 会标记为 `no-resources` 并跳过

### 掌握度

- 由「掌握度练习题」决定，一次全对也只有 90% 以上，**连续 3 次 90%+ 才满 100%**
- **本技能不代答**，因此推进完成后掌握度仍为 0%

### 其他任务类型（实测盘点）

| 类型 | 内容 | 能否自动化 |
|---|---|---|
| 知识点学习 | 各章资源（本技能主体） | ✅ |
| 话题讨论 | 回复话题（`topicPage` 内的讨论区输入框 + 发送） | ⚠️ 需用户审阅文本后再发 |
| 单元测试 / 考试 | 计分考核 | ❌ 不代答 |
| 课后复习 | AI 推荐练习（无薄弱题时为空） | 通常无事可做 |
| 课件资料 | 课件/教案（无资源时为空） | 通常无事可做 |

## 平台风控观察

- **没有**检测 `navigator.webdriver`、也没有 CDP 痕迹检测（至少 122 个知识点全程未触发）
- **真正的约束是"页面可见性"**：页面 hidden 时进度心跳被节流，等于白播（见 `pitfalls.md` 第 9 条）
- 并发播放（实测 4 路）**照常计分**，无并发限制；但并发数应经用户授权
- 未观察到弹题拦截；一旦出现，runner 会记录题目并跳过该知识点

---

## v2 实测补充（2026-12-21，RefSeq 无关；镜像 Edge 159，Node 24）

### 成绩构成与互动入口

- 「成绩考核标准」页（`/checkStandard/<courseId>/<catalogId>`）实测只列 5 项：掌握度 20% / 进度 20% / 作业测试 20% / 考试 20% / 线下成绩 20%。
- 「AI互动室」路由 `/singleCourse/aiInteractionRoom/<courseId>/<catalogId>`：默认话题「学生诊断室」「好笔记分享」；输入框 `#chatInput`（placeholder「我想说...」，上限 500）；发送按钮 `.chat-room-submit img`（**外层 div.click() 无效，要点 img**）。
- 「成绩分析 → AI应用」可见：AI课程助教互动、学伴互动次数、课程智能体互动次数、提问次数、使用 AI 工具/指令/智能体次数等指标；「课堂数据」当前为空。互动是否折算总评未确认，按用户要求仍执行。
- 成绩分析页「综合表现为 19.8 分」（学习进度 100%、掌握度刚起步时），口径未完全拆明，报告只引用官方五块权重。

### 掌握度练习（核心）

- 服务端掌握度接口：页面加载时 `POST https://kg-ai-run.zhihuishu.com/run/gateway/t/stu/knowledge-study/course-basic` 返回 `data.cakeThemeList[].knowledgeList[]`：`knowledgeId / knowledgeName / masteryPercentage / studyProgress / masteryState / freeExam`；`data.knowledgeStatistics.masteryPercentage` 为课程掌握度。请求体是加密 `secretStr`，**不要自己构造**，用 CDP Network 监听响应即可。
- 课程 55 个知识点 = 46 个可练 + 9 个 `freeExam=1`（免考不计成绩）。2026-12-21 初始 0% → 练完「管理的概念」后 2%（1/55）。
- 入口流程：`/learnPage/<courseId>/<kid>/<catalogId>?catalogActiveTab=personal` → 右下「知识点最高掌握度：x% [去提升]」按钮 `.simplified-mastery__action`（初始占位文本可能是「建设中」，要等异步变「去提升」）→ 点后到 `/masteryHistory/<courseId>/<catalogId>/<kid>` → 点 `.improve-btn`（去提升 →）→ 跳到 `studentexamcomh5.zhihuishu.com/studentReviewTestOrExam/<examTestId>/1/1/<courseId>/<encodedName>/1/true/true/true/1?...&foAiRun=1&point=1&classId=<catalogId>&pointId=<kid>&paperId=...&examPaperId=...&reviewQ=2`。
- 答题页是独立 H5（标题「作业考试」）：
  - 当前题：`.questionContent`；题号/题型 `.letterSortNum`（如 `1. 单选题`）；题干 `.questionName .centent-pre`；答题进度文本 `答题进度 xx%`。
  - 单选/判断：`ul.radio-view > li`，每个 `li .letterSort`（字母 A/B/…）、`.stem`（文字）、`.checkIcon`；选中态 `.checkIcon.checkedIcon`。判断题选项为 A 对 / B 错。
  - 多选：`.checkbox-views label.el-checkbox`（输入 `input[type=checkbox]`，选中态 `label.is-checked` / `input.checked`），字母 `.letterSort`，文字 `pre`。
  - 答题卡：`.custom-tree-answer-normal`，数字节点文字即题号；已答 class 含 `answer`（未答 `no-answer`）。点击数字可跳题。
  - 翻页：`.next-topic` / `.pre-topic`（`.nopre` 表示到头）。提交：`.reviewDone`（文字「提交作业」）。
  - **坑**：最后一题选完后答题卡要切题（点第 1 题）才计入；否则显示少 1 题、进度 83.3%。v2 submit 会循环核对。
- 提交后跳到 `ai-smart-course-student-pro.zhihuishu.com/point/<courseId>/<paperId>/<examTestId>/<kid>/<catalogId>?nodeName=...`；页面文本首部：`<知识点名>\n<本次得分>%\n掌握度\n<变化值>%\n最好成绩 <x>%`，后面 `总题数 N 已答对 M`。
- 分数规律实测（「管理的概念」，6 题卷）：第一次全对 97%；第二次 5/6 → 79%（-18）；第三次 4/6 → 71%（-8）；第四次 6/6 → 97%（+26）；第五次 6/6 → 97%（0）；第六次 6/6 → **100%**。即连续 3 次 ≥90% 到 100%，中途低于 90% 会回落。
- 每次 `去提升` 会重新抽题（同一题库不同组合，有单选/多选/判断）。同一道题平台判分答案可能和常识有出入（例：「下列关于管理性质的说法中,正确的是」平台参考答案为 A、B、C、D 全选，包括「管理是一种逻辑方法」）；以平台解析为准。
- 查看作答记录与解析：结果页 `.line1-count-link` → `/examPreview/...`，会显示每题「回答正确/错误」与「参考答案」。可用来复盘错题，但下次题面会变。
- 点击「重新答题」按钮实测出现「参数为空」提示、未直接重开；可靠做法是重新走 learnPage → 去提升 →  masteryHistory → 去提升。

### 任务·作业·考试

- `/singleCourse/taskAndExam/<courseId>/<catalogId>?taskType=3&activeKey=TaskAndExam` 当前显示「暂无数据」；考试待办接口 `get-exam-todo-tasks` / `get-all-exam-todo-tasks` 返回 `[]`。真实考试页面未实测。

### v2 新脚本对应

- `scripts/v2/zhs-mastery.mjs`：scan / start / submit / status（已实测）
- `scripts/v2/zhs-exam.mjs`：dump / fill / approve / deadline / status（未在真实考试实测）
- `scripts/v2/zhs-interact.mjs`：topics / post（已实测发送 1 条）
- `scripts/v2/monitor.mjs`：定时巡检（已实测正常路径）
