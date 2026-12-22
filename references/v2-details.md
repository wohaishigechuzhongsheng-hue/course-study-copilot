# v2 详细参考（环境变量、完整故障表与历史实测）

> 本文件承接从 `SKILL.md` 拆出的低频细节，日常刷课和答题子代理**不需要读取**，仅排障或首次配置时按需查阅。

## 1. 完整目录结构

```
scripts/
├── cdp.mjs doctor.mjs runner.mjs scan-courses.mjs report.mjs status.mjs ...   v1 视频进度链路（WORKERS 默认 4 上限 8）
├── launch-edge.ps1 supervise.ps1 stop.ps1 keepawake.ps1 windows-topmost.ps1   本机守护与置顶
├── v2/
│   ├── lib.mjs               公共 CDP 客户端（Node >= 22）
│   ├── question-bank.mjs     跨平台本地题库（防乱序指纹 + 满分 verified / 非满分 suspect）
│   ├── zhs-mastery.mjs       智慧树掌握度：scan / start / submit (--next) / pump / status
│   ├── zhs-exam.mjs          智慧树考试：dump / fill / approve / deadline / status
│   ├── zhs-interact.mjs      智慧树 AI 互动室：topics / post
│   ├── monitor.mjs           低频无历史巡检（支持 --compact 与 --mooc-workdir）
│   ├── study-review.mjs      本地题库盘点、考前复习指南/自测/Anki/汇总包导出
│   ├── selftest.mjs          v2 离线自检
│   ├── review-selftest.mjs   考前复习与汇总导出离线自检
│   └── README.md             v2 命令细节
└── icourse163/               中国大学 MOOC / SPOC 适配层（含 --dump-batch / --apply-batch）
references/
├── solver-protocol.md        无状态短命子代理答题协议 + 分层按需搜索
├── review-protocol.md        考前复习、错题盘点与结构化总结协议
├── compliance.md             边界约定
├── pitfalls.md               v1 + v2 踩坑记录
├── platform-internals.md     智慧树平台结构
└── platform-icourse163.md    中国大学 MOOC 平台结构
```

## 2. 关键环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `ZHS_WORKDIR` | `<cwd>\.zhs` | 运行数据目录（含 `courses.json`、`question-bank.json`、日志、答题包，分享前脱敏） |
| `ZHS_PORT` | `9222` | 镜像 Edge 本机 CDP 端口（实测常用 9223；无认证，勿暴露局域网） |
| `ZHS_PROFILE` | `%USERPROFILE%\.zhs-automation\edge-profile` | 独立镜像 Edge profile |
| `WORKERS` | `4` | 视频并发路数 1–8 |
| `TARGET_FRACTION` | `0.97` | 智慧树视频播放比例（平台门槛 0.80） |
| `KP_BUDGET_MIN` | `45` | 单知识点视频时间上限（分钟） |
| `POLL_MS` | `15000` | 视频进度轮询间隔（ms） |
| `DRY_RUN` | - | `=1` 只扫描不播放 |
| `ICOURSE_ALLOW_UNVERIFIED` | `0` | 仅 MOOC 自绘选项状态未知时手动放行 |

## 3. 故障速查

| 现象 | 原因 | 处置 |
|---|---|---|
| CDP 不可达 | Edge 未启动/退出 | `launch-edge.ps1 -Profile ... -Port ...` |
| 页面跳到 `login.zhihuishu.com` | 登录态过期 | 在镜像窗口扫码登录 |
| 视频进度停在 2%/0% | 窗口被完全遮挡判 `hidden` | 停守护后跑 `windows-topmost.ps1`；勿同时反置顶 |
| 掌握度按钮显示「建设中」 | 异步数据未回/该点无题 | 脚本会自动等待；仍不可用则跳过换下一个 |
| 掌握度全对后 97% 不是 100% | 平台需连续 3 次 ≥90% 才到 100% | 正常现象；全对题已自动进 `verified` 题库，后续 `pump` 会 0 token 连刷 |
| 答题卡少最后一题 | 最后一道切题后才写入 | `submit` 会切回第 1 题核对，未满 100% 拒绝提交 |
| 报题面与 pending 不一致 | 页面已重新抽题或过期 | 重新跑 `pump` / `start` |
| AI 互动室点发送没反应 | 外层 div.click 无效 | 脚本已改为点击 `.chat-room-submit img` |
| 成绩考核标准页无互动分 | 智慧树只列 5 项（各 20%） | 互动按需执行，不承诺直接加分 |
| MOOC SPOC 连点报并发限制 | 点击过快 | `fillSpocQuiz` 已放慢到 1.15s/次并自动关闭提示 |

## 4. 能力覆盖与验证状态概览

- **已验证能力**：
  - 离线自检与语法校验：`scripts/v2/selftest.mjs`、`scripts/v2/review-selftest.mjs` 与 `scripts/icourse163/selftest.mjs` 离线纯函数/静态自检。
  - 智慧树核心链路：多标签 1.0x 视频真播（含置顶保活与心跳守护）、知识点掌握度扫描/练习/自动连刷（含连续 3 次 ≥90% 达 100% 与抗洗牌本地题库复用）、AI 互动室发帖。
  - 中国大学 MOOC / SPOC 基础链路：课程扫描（MOOC 与 SPOC 标签页切换及新课卡真实地址探测）、SPOC 章节大纲展开与文档打开、1.0x 视频播放、单元测验抓题/外部答案回填/读回校验/提交确认。
- **需实机校准或尚未覆盖的边界**：
  - **高风险正式考试页**：考试自动复审与交卷逻辑已完成代码实现与离线自检，但正式考场的倒计时、二次确认弹层及强监考（人脸/摄像头）策略需在具体课程开考时按实机页面校准。
  - **MOOC 新版 React 前端长跑与主观作业/互评**：新版 React 课程页面多任务长跑稳定性仍需更多样本实机验证；单元作业主观题与学生互评当前仅支持发现与状态登记，不自动生成主观回答或互评打分。
