# 贡献指南（Contributing Guide）

欢迎为 `course-study-copilot` 提交改进与缺陷修复。提交 PR 前请遵守以下约定：

## 1. 运行环境与零依赖约束
- 所有 Node.js 脚本必须保持**零外部 npm 依赖**，仅使用 **Node.js >= 22** 内置模块（ES Modules，`.mjs`）。
- PowerShell 运维脚本兼容 Windows PowerShell 7（`pwsh`）。
- 保持现有 CLI 参数、输出字段与旧调用方（如 `start`/`submit`、v1 `runner.mjs` 等）的向后兼容。

## 2. 本地测试与校验
提交修改前，请运行对应的离线自检与语法检查（全部离线、无需登录、无需浏览器）：

```powershell
# 1. JavaScript 语法检查（以你修改的文件为准）
node --check scripts/v2/<modified>.mjs

# 2. v2 核心与题库/巡检离线自检
node scripts/v2/selftest.mjs

# 3. 考前复习与汇总导出的离线自检
node scripts/v2/review-selftest.mjs

# 4. 中国大学 MOOC / SPOC 适配层离线自检
node scripts/icourse163/selftest.mjs
```

## 3. 隐私与跨平台通用性红线
提交的代码、注释、测试样例、文档与评测用例**严禁包含**：
- 本机用户路径或用户名（例如 `C:\Users\<name>\...`），请改用 `$SKILL`、`<workdir>` 或环境变量占位。
- 真实账号、密码、Cookie、Token 或个人课程运行数据（`courses.json`、`question-bank.json`、`*.log`、`*.jsonl` 等）。
- 个人所属院校名称、教师姓名、真实课程名称或真实课程 ID（请统一使用 `示例课程`、`EXAMPLE-1000000001` 等占位）。
- 特定 Agent 运行时（Harness）的专有工具名、内部模型别名或调度器私有参数；文档和脚本协议应保持与底层运行时解耦。

## 4. PR 范围与提交流程
- 单个 PR 聚焦一个明确目标（如修一类 DOM 兼容问题、新增一种复习导出格式或补全自检），避免夹带无关格式重构。
- 若新增或修改 CLI 参数与产物格式，请同步更新 `README.md`、`scripts/v2/README.md` 或 `references/` 中对应说明。
- 提交前检查 `git status`，确保未误纳入 `.zhs/`、`mooc-work/`、`review/` 等本地运行时目录。
