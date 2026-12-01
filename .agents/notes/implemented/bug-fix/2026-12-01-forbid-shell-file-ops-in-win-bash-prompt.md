# Agent Note: 移除 win_bash 描述与引导中的 grep/sed/awk/find 推荐并改为禁用文件检索

Status: implemented

## Problem

在 Windows 端挂载 `@chenwei116057/dsh-win-bash` 后，工具自身的 JSON Schema `DESCRIPTION` 与注册在 `order: 1000`（`TOOL_BASH`）的 `dsh-win-bash:guidance` 提示段均明确推荐将 `win_bash` 用于 `pipelines, grep/sed/awk/find`。在推理模型的工具选择注意力分布中，工具自身 Schema 描述与靠后的 `TOOL_BASH` 提示段权重高于顶部 `extraSystemPrompt`，导致即便外层启用了专用工具优先策略，模型仍高频把检索与读文件（如 `grep ...; echo ...; sed -n` 复合一行命令）发往 `win_bash`。

此外，模型在使用 `win_bash` 执行合法的 `git` 或构建命令时，还习惯在开头拼接冗余的 `cd <workspace> &&`（导致 `ask` 审批模式下前缀放行规则失效），并在命令末尾接 `| head -20` / `| tail`——在默认未开 `pipefail` 的 bash 中会静默吞掉上游命令的非零退出码，同时截断 `git status`、构建或测试的关键行，使本已自带 64KB 自动截断与 `spillPath` 的工具反而丢失关键状态。

## Decision

在 `dsh-win-bash` 的 `DESCRIPTION` 与 `guidance()` 中做三项同步收紧（保持未发版的 `0.2.4`）：

1. 移除对 `grep/sed/awk/find` 的正向推荐，改为聚焦构建、测试、git、包管理、Shell 脚本等 CLI 工具，并同步增加显式反向禁令：当会话存在 `glob`、`grep`、`read`、`edit`、`write` 等专用工具时，禁止使用 `win_bash` 执行 `find`、`ls`、`grep`、`rg`、`cat`、`head`、`tail`、`sed`、`awk`、`>`/heredoc 或 `node -e`/`python -c` 文件读写绕路（含以 `;`、`&&`、`|`、`echo` 拼接的复合查看命令）；同时明确需要落盘 `script_path` 临时脚本时应写到仓库外的临时文件（或用完清理），避免污染工作区。
2. 将禁止 `cd <dir> &&` 提升至 `parameters.command.description`、`DESCRIPTION` 与 `guidance()` 的强禁令及正反例（同时在 `parameters.workdir.description` 呼应），并在 `OUTPUT_SCHEMA` 增加可选 `note` 字段：当 `command` 仍以 `cd <dir> &&` / `;` / 换行开头（排除 `~`、变量展开及多目录切换链）时照常执行，在 `renderResult` 末尾附带非阻塞 `[note: ...]` 软提醒以打破多轮上下文模仿。
3. 明确依赖工具自带的末尾截断与 `spillPath` 机制，禁止将命令（尤其是构建、测试或 `git status`）通过管道送入 `head`/`tail`，以免掩盖失败退出码并截断关键输出。

## Alternatives considered

### Why not 仅靠外部 `extraSystemPrompt` 覆盖而不修改 `dsh-win-bash`？

不改动本包源码可以零改动发版成本，靠外层提示词覆盖。但 `dsh-win-bash` 自身在工具 Schema `description` 和更靠后的 `TOOL_BASH` section 明确推荐 `grep/sed/awk/find`，外层顶部提示词很难压过工具说明书自相矛盾的正面引导；从源头修正才能根除冲突。

### Why not 在 `win_bash` 执行入口做运行期命令正则拦截？

运行期解析 `command` 并直接拒绝纯 `grep`/`find` 调用能达到 100% 强制约束。但 Shell 语法包含管道、变量、脚本文件（`script_path`）及合法构建脚本中夹带 `grep`/`sed` 的场景，静态命令识别极易误伤正常流水线任务，并破坏现有工具最小化执行契约，因此不在本包引入硬拦截。

### Why not 默认在 `bash -c` 中开启 `set -o pipefail`？

在子进程启动前强制加上 `set -o pipefail` 可以防止 `cmd | head` 静默吞掉上游命令的失败退出码。但对合法使用管道只读前几行结果的命令（上游写入端因管道提前关闭收到 `SIGPIPE` 返回退出码 `141`），`pipefail` 会将其误判为整条命令失败（`status: 'failed'`），破坏正常 Unix 管道语义，因此不启用 `pipefail`，而是在提示词中禁止对构建/测试/`git status` 接 `head`/`tail`。

### Why not 在运行期直接拒绝以 `cd <dir> &&` 开头的调用？

直接返回 `INVALID_ARGUMENT` 拒跑可以 100% 强制纠偏，但首次误写会造成整次命令失败并强制多跑一轮重试，对单行内包含合法多目录切换或边界语法也容易带来不必要的摩擦；改为在保持调用成功的同时附带非阻塞 `[note: ...]` 软提醒，即可在不中断当前任务的前提下打破多轮上下文模仿。

## Consequences

- **收益**：消除 `win_bash` 说明书与专用工具策略之间的正面冲突，从源头减少模型误用 `win_bash` 执行文件检索与复合只读脚本的倾向。
- **代价与限制**：提示词约束仍属模型侧引导，无法像运行期拦截那样做到 100% 硬阻断；同时已安装旧版 `<= 0.2.3` 的环境需升级本包，或配合 `dsh-default-overrides` 的 `discourageShellFileOps` 选项做兼容清洗。
- **后续部分取代**：禁令范围（放行管道过滤、日志重定向、喂给命令的 heredoc）与提示词分工已由 [拆分提示词职责并收窄文件禁令](2026-12-01-split-win-bash-prompt-roles-and-narrow-file-ban.md) 调整；本篇的问题背景与否决的运行期拦截、`pipefail` 方案仍然成立。

## Verification

- 在 `/Users/bill/WorkSpace/dsh-win-bash` 运行笔记校验脚本（`verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`）与 `npm test`，确认 `DESCRIPTION`、`dsh-win-bash:guidance`（含回退名 `bash`）均已移除 `grep/sed/awk/find` 推荐并包含禁用文件检索声明。
- 运行 `npm pack --dry-run --json` 确认发包产物仅含 `index.js`、`cordis.patch.yml`、`icon.svg`、`README.md`、`package.json`、`LICENSE`。
