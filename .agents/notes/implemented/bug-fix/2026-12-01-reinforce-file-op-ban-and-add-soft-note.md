# Agent Note: 强化 win_bash 文件禁令并增加运行期非阻塞提醒

Status: implemented

## Problem

在 `0.2.6`–`0.2.8` 移除 `pwsh` 优先级对比并在 `guidance()` 点名 `ls`/`find` 后，内网 DSH 会话中模型仍持续通过 `win_bash` 执行三类被禁操作：`ls common packages helpers;echo ---;ls -a packages`（多目录拼接列举）、`grep` 搜索以及 `node -e` 调用 `fs.readFile` 读文件。复盘暴露出四处耦合根因：

1. **多路径批量查询惯性**：模型想一轮查看多个目录或文件，在未看到「可并行调用多次 `glob`/`grep`/`read`」的明确替代方案时，会回退到 `ls a b; echo ---; ls -a b` 或 `node -e` 一次读取。
2. **正面示例削弱禁令**：`DESCRIPTION` 同一条禁令紧跟 `Fine: grep on output that is not a file or file list (\`git log | grep fix\`, \`npm ls | grep x\`)`，使上下文里同时出现 `no grep` 与 `Fine: grep`。
3. **`guidance()` 排序与表述给解释器留灰区**：`guidance()` 先列出宽泛放行的 `and other CLI tools`，再把 `NEVER use win_bash` 放在第二条句中，导致模型把 `node -e fs.readFile` 归类为普通 CLI 工具调用。
4. **缺少运行期负反馈**：此前只有 `cd <dir> &&` 会附带 `[note: ...]` 提醒；纯文件搜索或读写调用每次都干净返回结果，模型会在多轮上下文中不断模仿成功范例。

## Decision

1. **强化 `guidance()` 与 `DESCRIPTION`**：
   - `guidance()`（位于 [index.js](../../../../index.js)）将文件操作禁令提到第一条、`NEVER` 置首，明确给出「并行调用多个 `glob`/`grep`/`read`」的替代动作，具体点名 `ls`/`find`/`grep`/`rg`/`git grep`/`git ls-files`/`cat`/`sed`/`awk` 及 `node -e`/`python -c`（`fs.readFile`、`open()` 等），同时把用途条收窄为仅限无专用工具的任务（`Only use ... for tasks without a dedicated tool`），保持移除 `pwsh` 优先级对比。
   - `DESCRIPTION` 同步加入并行调用 `glob`/`grep`/`read` 替代拼接命令的提示，移除 `Fine: grep on output ...` 正面 `grep` 示例，保留 `NEVER use this tool for file search` 跨包匹配短语（供 `dsh-default-overrides` 的 `discourageShellFileOps` 识别）以及日志重定向、喂给命令的 heredoc 放行。
2. **新增运行期非阻塞提醒 `shellFileOpNote(command, toolName)`**：
   - 在 `runCall` 中与 `leadingCdNote` 并行计算，非空提示按顺序合并写入 `result.note`（在输出末尾渲染为 `[note: ...]`），不阻断命令执行、不改变 `status` 或 `exitCode`。
   - 因 `win_bash` 始终以 `stdin: 'ignore'` 启动，先通过引号/转义/heredoc 感知的 `splitPipelineHeads(command)` 按 `&&`、`||`、`;`、`\n` 切分语句，再截取每条语句首个单 `|` 之前的**管道头部**并剥离前置环境变量赋值（`stripLeadingAssignments`），仅在头部识别文件操作命令：
     - 列举/找文件：`ls`、`find`、`git ls-files` → 引导 `glob`；
     - 内容检索：`grep`、`egrep`、`fgrep`、`rg`、`git grep` → 引导 `grep`；
     - 读改文件：`cat`（排除仅作管道输入、无 `>` 重定向的 `cat <<EOF | ...`；带 `>` 引导 `write`，其余引导 `read`）、`head`、`tail`、`awk` → 引导 `read`；`sed`（带 `-i` 引导 `edit`，其余引导 `read`）；
     - 解释器文件读写：`node`/`node.exe` 带 `-e`/`-p`/`--eval`/`--print` 且含 `readFile`/`readFileSync`/`writeFile`/`writeFileSync`/`readdir`/`readdirSync`/`globSync`/`createReadStream`/`createWriteStream`/`openSync`，以及 `python`/`python3`/`py` 带 `-c` 且含 `open(`、`.read_text(`/`.write_text(`/`.glob(`/`.rglob(`/`.iterdir(`、`os.listdir(`/ `os.walk(`、`glob.glob(` → 引导 `read`/`write`/`glob`。
   - 非文件流过滤管道（如 `git log | grep fix`、`npm ls | grep react`）、引号参数与 heredoc 正文（如 `git commit -F - <<'EOF'`）、无文件 I/O 的 `node -e`/`python -c`、以及 `script_path` 与失败调用均不触发提醒。

## Alternatives considered

### Why not 直接返回 `INVALID_ARGUMENT` 拒跑匹配到的 `grep`/`ls`/`node -e`？

运行期硬拦截能 100% 阻止命令落地，但风险过高：合法脚本片段（如构建设施内含子命令、或宿主会话未开放 `glob`/`read`/`grep` 的场景）会直接失败并浪费一轮；延续 [禁用 Shell 文件操作](2026-12-01-forbid-shell-file-ops-in-win-bash-prompt.md) 采用的非阻塞 `[note: ...]` 策略，可在零破坏面下向多轮上下文注入纠偏信号。

### Why not 用整串正则扫描命令而不是先拆管道头部？

直接对整条 `command` 匹配 `grep`、`ls` 或 `cat` 会误伤 `git log | grep fix`、`npm ls | grep x`、`git commit -m "fix: ls; grep"` 以及 heredoc 提交说明正文；按引号与 heredoc 边界切出管道头部后再匹配，能把误报压到最低。

### Why not 连带拦截所有 `> file` 重定向？

静态文本无法可靠区分合法日志重定向（`make > build.log 2>&1`）与绕过 `write` 工具写源码/配置文件，因此仅在 `cat <<... > file` 显式写文件模式或解释器文件写入 API 上提醒。

## Consequences

- **收益**：消除 `DESCRIPTION` 中 `Fine: grep` 对禁令的自相矛盾；给模型明确的多目标并行调用出口；对实际仍通过 `win_bash` 触发的 `ls`/`find`/`grep`/`cat`/`sed`/`awk` 与 `node -e`/`python -c` 文件 I/O 给出即时工具名纠偏，打断上下文模仿。
- **代价与限制**：仍属非阻塞软提醒，首轮调用仍会执行；`script_path` 外部脚本内容不作扫描；若某宿主会话实际未提供 `glob`/`grep`/`read`，软提醒仍会提及这些工具名。提示词与软提醒效果仍需在真实内网 Windows DSH 新会话中观测验证。
- **关联变更**：部分取代 [拆分提示词职责并收窄文件操作禁令](2026-12-01-split-win-bash-prompt-roles-and-narrow-file-ban.md) 中 `DESCRIPTION` 保留 `Fine: grep` 示例及 `guidance()` 的旧措辞。

## Verification

- 在 `/Users/bill/WorkSpace/dsh-win-bash` 运行 `node --test test/plugin.test.mjs`，覆盖强化后的提示词断言、并行替代文案、`shellFileOpNote` 各类正反例（含 `ls ...; echo ---; ls -a ...`、`grep`、`node -e fs.readFileSync`、`python3 -c open()`、管道下游 `git log | grep`、heredoc、`cd` + `grep` 组合及回退工具名 `bash`）。
- 运行 `verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts` 校验笔记结构与互链。
