# 无状态 AI 复习总结协议

本协议用于将 `scripts/v2/study-review.mjs` 导出的脱敏题包 `review-pack.json` 提炼为可直接背诵与辨析的深度学习笔记 `study-summary.md`。

## 1. 隔离与 token 纪律
- **单次短命无状态执行**：仅启动一个独立、无历史的短命子代理（若当前运行环境不支持子代理，则在全新会话中执行）。
- **最小读取范围**：只允许读取 `<REVIEW_PACK_PATH>`（即 `review-pack.json`）并写入 `<STUDY_SUMMARY_PATH>`（即 `study-summary.md`）；**严禁**读取 `SKILL.md`、`README.md` 或任何脚本源码。
- **零隐私输入**：`review-pack.json` 已剥离本地路径、链接、Cookie 与账号信息；总结过程不引入任何个人隐私或本地环境信息。

## 2. 大题库分片规则（`stats.total > 80`）
当 `review-pack.json` 中 `stats.total > 80` 时，禁止一次性把整包塞入单次上下文，应按课程分片生成并逐门总结：
1. 先运行 `node scripts/v2/study-review.mjs stats --workdir <workdir> --compact` 获取 `byCourse` 列表。
2. 对每门课程分别导出专属题包：
   `node scripts/v2/study-review.mjs build --workdir <workdir> --course "<课程名>" --out "<outDir>/<courseSlug>" --format pack`
3. 每门课程独立启动一个无状态总结任务，各自生成 `study-summary.md` 后再合并目录或分科归档。

## 3. `study-summary.md` 必需结构
输出文件必须包含以下四个一级小节（标题保持一致）：
1. **一、核心知识脉络与高频考点提纲**
   - 按课程与知识点归纳概念之间的逻辑关联与考查方向，提炼主干知识，禁止机械逐题抄录。
2. **二、高频易错点与错题深度辨析**
   - 优先剖析 `status === "suspect"` 与 `wrongCount > 0` 的题目。
   - 针对每道易错题，点明正确结论成立的核心依据，并结合 `prevWrong` 解释干扰项为什么错、常见思维误区在哪里。
   - 对 `status === "suspect"` 题目显式标注「待人工/二次核实」，说明争议点或关键判别条件。
3. **三、易混概念对比表**
   - 使用标准 Markdown 表格横向对比高频易混概念（例如：定义/适用条件/典型特征/常见混淆点）。
4. **四、考前 5 分钟速记清单 / 记忆口诀**
   - 提炼高密度、可快速浏览的条列式结论、数字边界或对比口诀，方便考前突击记忆。

## 4. 派发 Prompt 模板
> 你是无状态复习总结助手，严禁读取任何技能文档或脚本。请仅读取 `<REVIEW_PACK_PATH>` 中的题目与统计数据，严格按以下四部分结构生成中文 Markdown 复习笔记并写入 `<STUDY_SUMMARY_PATH>`：
> 1. 一、核心知识脉络与高频考点提纲（按课程/知识点归纳概念关系，不机械抄题）
> 2. 二、高频易错点与错题深度辨析（优先剖析 `status=suspect` 与 `wrongCount>0` 的题目，结合 `prevWrong` 说明干扰项为何错误）
> 3. 三、易混概念对比表（使用 Markdown 表格横向对比）
> 4. 四、考前 5 分钟速记清单 / 记忆口诀
> 完成后只回一行：`OK <total>题(<courses>门课) -> <STUDY_SUMMARY_PATH>`。
