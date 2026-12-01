# Agent Note: 移除 win_bash 描述与引导中的 grep/sed/awk/find 推荐并改为禁用文件检索

Status: implemented

## Problem

在 Windows 端挂载 `@chenwei116057/dsh-win-bash` 后，工具自身的 JSON Schema `DESCRIPTION` 与注册在 `order: 1000`（`TOOL_BASH`）的 `dsh-win-bash:guidance` 提示段均明确推荐将 `win_bash` 用于 `pipelines, grep/sed/awk/find`。在推理模型的工具选择注意力分布中，工具自身 Schema 描述与靠后的 `TOOL_BASH` 提示段权重高于顶部 `extraSystemPrompt`，导致即便外层启用了专用工具优先策略，模型仍高频把检索与读文件（如 `grep ...; echo ...; sed -n` 复合一行命令）发往 `win_bash`。

## Decision

在 `dsh-win-bash` 的 `DESCRIPTION` 与 `guidance()` 中移除对 `grep/sed/awk/find` 的正向推荐，改为聚焦构建、测试、git、包管理、Shell 脚本与 POSIX CLI 管道，并同步增加显式反向禁令：当会话存在 `glob`、`grep`、`read`、`edit`、`write` 等专用工具时，禁止使用 `win_bash` 执行 `find`、`ls`、`grep`、`rg`、`cat`、`head`、`tail`、`sed`、`awk` 或 `>`/heredoc 写文件（含以 `;`、`&&`、`|`、`echo` 拼接的复合查看命令）。

## Alternatives considered

### Why not 仅靠外部 `extraSystemPrompt` 覆盖而不修改 `dsh-win-bash`？

不改动本包源码可以零改动发版成本，靠外层提示词覆盖。但 `dsh-win-bash` 自身在工具 Schema `description` 和更靠后的 `TOOL_BASH` section 明确推荐 `grep/sed/awk/find`，外层顶部提示词很难压过工具说明书自相矛盾的正面引导；从源头修正才能根除冲突。

### Why not 在 `win_bash` 执行入口做运行期命令正则拦截？

运行期解析 `command` 并直接拒绝纯 `grep`/`find` 调用能达到 100% 强制约束。但 Shell 语法包含管道、变量、脚本文件（`script_path`）及合法构建脚本中夹带 `grep`/`sed` 的场景，静态命令识别极易误伤正常流水线任务，并破坏现有工具最小化执行契约，因此不在本包引入硬拦截。

## Consequences

- **收益**：消除 `win_bash` 说明书与专用工具策略之间的正面冲突，从源头减少模型误用 `win_bash` 执行文件检索与复合只读脚本的倾向。
- **代价与限制**：提示词约束仍属模型侧引导，无法像运行期拦截那样做到 100% 硬阻断；同时已安装旧版 `<= 0.2.3` 的环境需升级本包，或配合 `dsh-default-overrides` 的 `discourageShellFileOps` 选项做兼容清洗。

## Verification

- 在 `/Users/bill/WorkSpace/dsh-win-bash` 运行笔记校验脚本（`verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`）与 `npm test`，确认 `DESCRIPTION`、`dsh-win-bash:guidance`（含回退名 `bash`）均已移除 `grep/sed/awk/find` 推荐并包含禁用文件检索声明。
- 运行 `npm pack --dry-run --json` 确认发包产物仅含 `index.js`、`cordis.patch.yml`、`icon.svg`、`README.md`、`package.json`、`LICENSE`。
