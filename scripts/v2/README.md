# v2 脚本说明（智慧树新形态课程 + 跨平台题库 + 考前复习）

所有脚本只依赖 Node >= 22（零 npm 依赖）。默认 CDP 端口 `ZHS_PORT` 或 `9222`，运行目录 `--workdir`（或 `ZHS_WORKDIR`，默认 `<cwd>/.zhs`）。所有 JSON 输出默认单行紧凑（加 `--full` 输出缩进全量）。

## 1. 跨平台本地题库 `question-bank.mjs`
- 持久化文件：`<workdir>/question-bank.json`（智慧树与 `icourse163` 共用同一模块）。
- 抗洗牌指纹：按规范化「题型 + 题干 + 排序后选项原文集合」计算 16 位 SHA-1；单选/多选存选项原文数组，判断存 boolean，填空存字符串数组。
- 防污染规则：**仅整卷全对**（智慧树 `已答对 === 总题数`，MOOC `得分 === 满分`）才写入 `verified` 允许 0 token 自动填涂；非满分轮次把未验证题标为 `suspect`（不自动填涂，下次抽到自动提示模型定点联网检索），且不降级既有 `verified` 题。

## 2. 掌握度练习 `zhs-mastery.mjs`

```powershell
$SKILL = '<path-to-course-study-copilot>'
$V2 = Join-Path $SKILL 'scripts\v2'
node "$V2\zhs-mastery.mjs" scan   --workdir $W --key <courseKey>
node "$V2\zhs-mastery.mjs" pump   --workdir $W --key <courseKey> [--kid <kid>] [--max-attempts 5] [--max-auto-submits 20]
node "$V2\zhs-mastery.mjs" submit --workdir $W --key <courseKey> --kid <kid> --answers <answers.json> --next
node "$V2\zhs-mastery.mjs" status --workdir $W --key <courseKey> [--full]
```

- `pump`：自动挑待练知识点进入答题页；若整卷 100% 命中 `verified` 题库则直接 0 token 填涂提交并继续连刷；只要遇到未命中/`suspect` 题就立即停下并输出极简 `quiz/unsolved-<key>-<kid>.json` 供短命无状态子代理作答。
- `submit --next`：支持 `--answers` 只填未命中题（自动与题库命中项合并），提交并更新题库后继续自动连刷后续缓存命中轮次。
- 旧子命令 `start` / `submit`（不含 `--next`）完全向后兼容。

## 3. 考试全自动 `zhs-exam.mjs`

```powershell
node "$V2\zhs-exam.mjs" dump     --workdir $W --id <examId>
node "$V2\zhs-exam.mjs" fill     --workdir $W --id <examId> --answers <answers.json> [--no-submit]
node "$V2\zhs-exam.mjs" approve  --workdir $W --id <examId>
node "$V2\zhs-exam.mjs" deadline --workdir $W --id <examId>
```

- `dump` 会额外输出极简 `exam/unsolved-<id>.json`（保留整卷复查，同时为平时已验证题目附带 `bankHint` 减少重复搜索）。
- `fill` 填完后逐题读回校验，全部一致即自动交卷并写 `review-<id>.md`；任一题不一致标 `needs-review` 拒绝交卷。

## 4. 互动 `zhs-interact.mjs`

```powershell
node "$V2\zhs-interact.mjs" topics --workdir $W --key <courseKey>
node "$V2\zhs-interact.mjs" post   --workdir $W --key <courseKey> --topic 好笔记分享 --text-file <utf8.txt> [--dry-run]
```

## 5. 低频无历史巡检 `monitor.mjs`

```powershell
node "$V2\monitor.mjs" --workdir $W [--mooc-workdir $MW] --port 9223 --done-streak 2 --compact
```

- 推荐每 **2 小时**触发一次**独立无历史会话**（避免长会话上下文膨胀）。
- `--compact` 输出单行 JSON（含 `status / okStreak / errStreak / goal / stopSchedule / pauseAlert / need / bank / actions`），退出码 `0=ok / 1=error / 2=warn`。

## 6. 考前复习与题库汇总 `study-review.mjs`

```powershell
node "$V2\study-review.mjs" stats --workdir $W [--course <courseKey>] [--compact]
node "$V2\study-review.mjs" build --workdir $W [--out <dir>] [--course <courseKey>] [--only-mistakes] [--format guide,selftest,anki,pack] [--compact]
```

- `stats`：只读盘点本地 `question-bank.json`（及课程运行状态）中的题量、题型分布、`verified`/`suspect`/错题统计。
- `build`：将本地题库按需筛选导出为复习产物（默认写入 `<workdir>/review/` 或 `--out` 指定目录）：
  - `guide`：复习指南骨架与高频错题清单
  - `selftest`：隐藏答案的自测练习卷与核对答案表
  - `anki`：制表符分隔的 Anki 记忆闪卡导入文件
  - `pack`：分批精简 JSON 汇总包，供模型生成考前重点总结与错题复盘（协议见 `references/review-protocol.md`）
- 常用参数：`--course` 按课程过滤，`--only-mistakes` 仅导出错题/未通过题，`--format` 指定导出格式子集，`--compact` 输出单行紧凑 JSON 摘要。

## 7. 离线自检 `selftest.mjs` / `review-selftest.mjs`

```powershell
node "$V2\selftest.mjs"
node "$V2\review-selftest.mjs"
```
