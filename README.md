# Course Study Copilot（网课学习助手）

> 面向 **智慧树（知到 / 新形态课程）** 与 **中国大学 MOOC（icourse163.org / SPOC）** 的零依赖本地 Agent Skill：覆盖课程进度辅助、跨平台抗洗牌题库、低 Token 无状态批量作答，以及一键题目总结与考前复习工具链。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-green.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/npm%20deps-0-brightgreen.svg)](#架构特点)

---

## 核心功能

| 模块 | 能力说明 | 支持平台 |
| --- | --- | --- |
| **课程视频推进** | 独立镜像 Microsoft Edge 1.0x 真实播放、窗口防遮挡置顶、4–8 路并发守护与防休眠 | 智慧树、中国大学 MOOC / SPOC |
| **抗洗牌本地题库** | 按「题型 + 规范化题干 + 排序选项集合」生成指纹（schema v2），题号与选项顺序打乱仍精确命中；仅整卷满分晋升 `verified` 实现 0-token 自动填涂 | 智慧树 + MOOC 跨平台共用 |
| **省 Token 批量答题** | 智慧树 `pump` 自动连刷、MOOC `--dump-batch` 合并导出；零额外 API key，仅把未命中题包交给短命无状态子代理，常规题直答、疑题定点检索 | 智慧树、中国大学 MOOC / SPOC |
| **题目总结与考前复习** | 跨平台合并题库，0-token 一键生成**复习讲义/错题本**、**无答案自测卷**、**Anki 闪卡（TSV）**，并支持按需生成精简复习包交给 AI 输出**知识点提纲与错题辨析** | 智慧树 + MOOC 跨平台合并 |
| **考试复审与互动** | 逐题读回校验填涂一致性后交卷（遇强监考/人脸识别自动暂停）；支持 AI 互动室与课堂交流区扫描 | 智慧树、中国大学 MOOC / SPOC |
| **低频无历史巡检** | 每 2 小时独立会话只读检查 CDP / 登录态 / 进度 / 题库统计，达标自动停任务，异常连续失败告警 | 跨平台统一监控 |

---

## 架构特点

- **零外部 npm 依赖**：全部脚本使用 Node.js >= 22 原生 `fetch` 与 `WebSocket` 直连本机镜像 Edge 的 CDP 端口（`127.0.0.1:9222/9223`），不依赖任何浏览器扩展或第三方自动化框架。
- **跨 Agent Harness 通用**：不绑定特定 AI 客户端或私有工具名称；无硬编码个人路径，可直接放入任意支持 `SKILL.md` 的 Agent 技能目录运行。
- **数据留在本地**：登录态、课程清单、本地题库与复习导出物全部保存在你指定的本地工作目录，不包含任何云端上报。

```text
course-study-copilot/
├── SKILL.md                          # Agent 技能精简入口（跨 Harness 通用）
├── LICENSE                           # MIT 协议
├── config/                           # 脱敏示例配置
├── evals/                            # 技能触发与行为评估用例
├── references/
│   ├── solver-protocol.md            # 短命无状态答题子代理协议
│   ├── review-protocol.md            # 题目深度总结与考前复习协议
│   ├── compliance.md                 # 安全与合规使用边界
│   ├── v2-details.md                 # 环境变量与故障速查
│   ├── pitfalls.md                   # 平台适配经验与踩坑记录
│   ├── platform-internals.md         # 智慧树前端结构说明
│   └── platform-icourse163.md        # 中国大学 MOOC / SPOC 结构说明
└── scripts/
    ├── *.mjs / *.ps1                 # 镜像 Edge 启动、守护、置顶与视频播放链路
    ├── sync-to-local.ps1             # 将开发版一键同步到本机 skills 目录
    ├── v2/
    │   ├── question-bank.mjs         # 跨平台抗洗牌题库引擎（schema v2，兼容 v1）
    │   ├── study-review.mjs          # 题目总结与考前复习导出引擎
    │   ├── zhs-mastery.mjs           # 智慧树掌握度自动连刷（pump / submit --next）
    │   ├── zhs-exam.mjs              # 智慧树考试取题、回填与校验交卷
    │   ├── zhs-interact.mjs          # 智慧树 AI 互动室
    │   ├── monitor.mjs               # 低频无历史统一巡检
    │   ├── selftest.mjs              # v2 核心与题库离线自测
    │   └── review-selftest.mjs       # 复习引擎离线自测
    └── icourse163/                   # 中国大学 MOOC / SPOC 适配层与离线自测
```

---

## 快速开始

### 1. 环境准备
- Windows + PowerShell 7（`pwsh`）
- Node.js >= 22
- Microsoft Edge

### 2. 启动独立镜像浏览器并登录
```powershell
$SKILL = '<你的 course-study-copilot 目录>'
$W = Join-Path (Get-Location) 'zhs-work'
$env:ZHS_WORKDIR = $W
$env:ZHS_PORT = '9223'
$env:ZHS_PROFILE = Join-Path $env:USERPROFILE '.zhs-automation\edge-profile'

pwsh -NoProfile -File "$SKILL\scripts\launch-edge.ps1" -Profile $env:ZHS_PROFILE -Port $env:ZHS_PORT
# 在弹出的独立 Edge 窗口中完成本人账号扫码登录，然后自检并扫描课程：
node "$SKILL\scripts\doctor.mjs" --workdir $W
node "$SKILL\scripts\scan-courses.mjs" --workdir $W
```

### 3. 刷课与题库沉淀
- **智慧树掌握度自动连刷**：
  ```powershell
  node "$SKILL\scripts\v2\zhs-mastery.mjs" scan --workdir $W --key <courseKey>
  node "$SKILL\scripts\v2\zhs-mastery.mjs" pump --workdir $W --key <courseKey>
  ```
- **中国大学 MOOC / SPOC 批处理测验**：
  ```powershell
  $MW = Join-Path (Get-Location) 'mooc-work'
  node "$SKILL\scripts\icourse163\icourse163.mjs" scan --workdir $MW --port $env:ZHS_PORT
  node "$SKILL\scripts\icourse163\icourse163.mjs" quiz --workdir $MW --course 1 --dump-batch --compact
  ```

### 4. 一键总结题目与考前复习
```powershell
# 查看题库统计
node "$SKILL\scripts\v2\study-review.mjs" stats --workdir $W --workdir $MW --compact

# 0-token 导出全套复习材料（讲义/错题本 + 无剧透自测卷 + Anki 闪卡 + 精简复习包）
node "$SKILL\scripts\v2\study-review.mjs" build --workdir $W --workdir $MW --out "$W\review" --compact

# 考前错题突击（仅导出待核查 suspect 题与曾做错过的题）
node "$SKILL\scripts\v2\study-review.mjs" build --workdir $W --only-mistakes --format guide,anki
```

导出目录中将生成：
- `review-guide.md`：按课程与知识点整理的复习讲义，置顶待核查与历史错题。
- `self-test.md`：无答案剧透的自测卷，每题附折叠式参考答案。
- `flashcards.tsv`：可直接导入 Anki / Quizlet 的三列制表符闪卡。
- `review-pack.json`：不含本地路径与隐私信息的精简题包，可按 [`references/review-protocol.md`](./references/review-protocol.md) 交给单次 AI 总结生成 `study-summary.md`（知识脉络、易错辨析、概念对比表、考前速记口诀）。

### 5. 本地离线测试与同步安装
```powershell
# 运行全部离线自测（无需登录或打开浏览器）
node scripts/v2/selftest.mjs
node scripts/v2/review-selftest.mjs
node scripts/icourse163/selftest.mjs

# 同步到本机 Agent skills 目录（可先加 -DryRun 预览）
pwsh -NoProfile -File scripts/sync-to-local.ps1 -DryRun
```

---

## 合规与免责声明

- 本项目以 **MIT License** 开源，仅用于个人学习进度管理、本地题库沉淀、错题复盘与考前复习。
- 请仅在**本人合法账号**下使用，并自行核实及遵守所在学校、课程平台的相关规定；切勿用于代刷牟利、批量账号滥用或绕过平台监考机制。
- 所有 CDP 调试端口仅绑定本机回环地址（`127.0.0.1`），请勿将其暴露到局域网或公网，分享工作目录前请务必清理本地登录态与运行数据。
- 详细工程与安全边界见 [`references/compliance.md`](./references/compliance.md)。

## License

[MIT](./LICENSE)
