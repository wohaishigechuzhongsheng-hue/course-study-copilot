---
name: course-study-copilot
description: 网课学习助手（v2.2）：面向智慧树（知到/新形态课程）与中国大学 MOOC（icourse163.org/SPOC）的零依赖本地学习与题目复习技能。支持 1.0x 多并发视频、跨平台抗洗牌题库 0-token 缓存、短命无状态批量答题、互动与考试自动复审交卷、每 2 小时无历史低频巡检，以及一键复习讲义/错题本/自测卷/Anki 闪卡与 AI 深度总结。用于智慧树、知到、中国大学MOOC、网易慕课、掌握度、自动答题、考试、题目总结、错题本、考前复习。
license: MIT
---

# 网课学习助手（Course Study Copilot v2.2）

仅限本人账号与独立镜像 Edge profile，覆盖智慧树与中国大学 MOOC / SPOC：线上可计分项学习推进（视频 1.0x 可见 4–8 路；考试自动复审无误即交卷，遇强监考/人脸识别暂停）与**题库沉淀、错题复习总结**。

**省 Token 铁律**：
1. **先走本地题库**：`<workdir>/question-bank.json`（schema v2，抗洗牌）；仅整卷满分进 `verified` 0-token 自动填涂，非满分标 `suspect` 且保留完整题干/选项/错题次数供复习。
2. **短命无状态子代理答题（零 API key）**：禁主会话逐点循环。遇 `unsolved*.json` / `batch-unsolved.json`，派全新短命子代理（常规批用轻量快速模型，考试/疑难批用强推理模型；**禁读本卡及脚本**，只读题包写紧凑 JSON，见 `references/solver-protocol.md`；无子代理环境则按批开独立新会话）。
3. **分层按需检索**：掌握度/测验默认直答不搜；仅 `suspect`、低置信题、考试疑题定点联网检索（≤2 次/题；无联网工具则跳过标注）。
4. **文档按需读**：日常只看本卡；环境变量/故障表见 `references/v2-details.md`，踩坑见 `references/pitfalls.md`。

## 1. 启动与动态路径

将 `$SKILL` 指向本 `SKILL.md` 所在目录（勿硬编码绝对路径）：

```powershell
$SKILL = '<path-to-course-study-copilot>'
$S = Join-Path $SKILL 'scripts'; $V2 = Join-Path $S 'v2'; $I = Join-Path $S 'icourse163'
$W = Join-Path (Get-Location) 'zhs-work'; $env:ZHS_WORKDIR = $W; $env:ZHS_PORT = '9223'
$env:ZHS_PROFILE = Join-Path $env:USERPROFILE '.zhs-automation\edge-profile'

pwsh -NoProfile -File "$S\launch-edge.ps1" -Profile $env:ZHS_PROFILE -Port $env:ZHS_PORT
node "$S\doctor.mjs" --workdir $W
node "$S\scan-courses.mjs" --workdir $W
```

## 2. 智慧树新形态课程

```powershell
# 视频进度（1.0x 置顶可见，默认 4 路守护；停止用 stop.ps1）
pwsh -NoProfile -File "$S\supervise.ps1" -Workdir $W -Workers 4 -Port $env:ZHS_PORT -Profile $env:ZHS_PROFILE

# 掌握度（连续 3 次 >=90% 达 100%，单点 <=5 轮；全对进 verified 题库）
node "$V2\zhs-mastery.mjs" scan --workdir $W --key <courseKey>
node "$V2\zhs-mastery.mjs" pump --workdir $W --key <courseKey>
# status=need_answers -> 短命子代理读 unsolvedFile 写 {"1":["A"]} -> 提交并连刷：
node "$V2\zhs-mastery.mjs" submit --workdir $W --key <courseKey> --kid <kid> --answers <answersFile> --next

# AI 互动室与考试（dump 含 bankHint -> 强推理复查 -> fill 校验通过即交卷）
node "$V2\zhs-interact.mjs" topics --workdir $W --key <courseKey>
node "$V2\zhs-interact.mjs" post   --workdir $W --key <courseKey> --topic 好笔记分享 --text-file <utf8.txt>
node "$V2\zhs-exam.mjs" dump|fill|approve|deadline --workdir $W --id <examId> [--answers <answers.json>]
```

## 3. 中国大学 MOOC / SPOC

```powershell
$MW = Join-Path (Get-Location) 'mooc-work'
node "$I\icourse163.mjs" doctor|scan --workdir $MW --port $env:ZHS_PORT
node "$I\icourse163.mjs" learn --workdir $MW --port $env:ZHS_PORT --kind video --workers 4

# 测验批处理：① 全命中 0-token 提交，其余合并 batch-unsolved.json ② 单次短命子代理写 batch-answers.json ③ 批量提交
node "$I\icourse163.mjs" quiz --workdir $MW --course 1 --dump-batch --compact
node "$I\icourse163.mjs" quiz --workdir $MW --course 1 --apply-batch <batch-answers.json> --compact

# 考试 / 讨论 / 看板
node "$I\icourse163.mjs" exam|status --workdir $MW --compact
node "$I\icourse163.mjs" discuss --workdir $MW --scan-only
```

## 4. 题目总结与考前复习（0-token 导出 + 按需 AI 精讲）

```powershell
# 跨平台统计 / 0-token 导出（讲义错题本 + 无剧透自测卷 + Anki 闪卡 + 脱敏复习包）
node "$V2\study-review.mjs" stats --workdir $W --workdir $MW --compact
node "$V2\study-review.mjs" build --workdir $W --workdir $MW --out "$W\review" --compact
# 考前错题突击（按课程或仅导出 suspect / 曾错题）
node "$V2\study-review.mjs" build --workdir $W --course <关键词> --only-mistakes --format guide,anki
```

- **按需 AI 深度总结**：派 **1 个短命子代理**只读 `review-pack.json`，按 `references/review-protocol.md` 生成 `study-summary.md`（知识脉络、错题辨析、易混对比表、考前速记口诀；题量 >80 按 `--course` 分片）。

## 5. 低频无历史定时巡检（每 2 小时独立会话）

- 每 **2 小时**起**独立无历史会话**（禁复用长会话累加；无内置定时环境改用系统计划任务/本地脚本）。
- 巡检指令（禁读任何文档）：
  > 只跑 `node "<V2>\monitor.mjs" --workdir <W> [--mooc-workdir <MW>] --port <PORT> --done-streak 2 --compact`：① `CDP_UNREACHABLE` 跑 `launch-edge.ps1` 重试；② `LOGIN_REQUIRED` 通知扫码；③ `EXAM_AWAITING_REVIEW`/`MOOC_EXAM_AWAITING_SUBMIT` 恢复交卷；④ `stopSchedule:true` 停任务；⑤ `pauseAlert:true` 且修不好停任务告警。无异常只回一行摘要。

## 6. 按需参考（勿预读）
- 答题 / 复习协议：`references/solver-protocol.md`、`references/review-protocol.md`
- 细节 / 踩坑 / 合规：`references/v2-details.md`、`references/pitfalls.md`、`references/compliance.md`
- MOOC 详解：`scripts/icourse163/README.md`
