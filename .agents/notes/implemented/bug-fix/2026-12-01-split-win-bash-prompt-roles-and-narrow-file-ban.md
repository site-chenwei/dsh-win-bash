# Agent Note: 拆分 win_bash 提示词职责并收窄文件操作禁令

Status: implemented

## Problem

[禁用 Shell 文件操作](2026-12-01-forbid-shell-file-ops-in-win-bash-prompt.md) 落地后，`DESCRIPTION` 与 `dsh-win-bash:guidance` 再次出现大段逐字重复：用途、文件禁令、`cd` 禁令、`head`/`tail`、`script_path`、前台执行六条同时出现在两处，`cd` 禁令连同 `workdir` 参数描述共出现 4 次。两段每轮都进上下文，重复约占四成，叠加的 `NEVER` 也容易让模型过度规避合法用法。

同时禁令字面范围过宽：`grep ... including | one-liners` 连 `git log | grep fix` 这类过滤命令输出的管道也禁掉，`>`/heredoc 连 `make > build.log`、`git commit -F - <<'EOF'` 也禁掉。另有几处缺少可执行信息：`script_path` 只说「写到仓库外临时文件」却不给路径（模型自然选的 `/tmp/x.sh` 恰好被拒）；「servers/watchers hold until timeoutMs」没说超时后进程树被杀；`timeoutMs` 不提示长构建应调大。`leadingCdNote` 还硬编码 `win_bash`，回退注册为 `bash` 时提示名错误。

## Decision

- **职责拆分**：工具 `description` 只写本工具契约（语法、工作目录、生命周期、输出截断、结果标记）；`guidance()` 只写 `win_bash` / `pwsh` / 专用文件工具之间怎么选、`danger-full-access` 限制与 MSYS 路径坑，不再重复工具契约。
- **`cd` 禁令收敛到两处**：`DESCRIPTION` 工作目录条（带正反例）与 `parameters.command.description`；`workdir` 参数描述与 `guidance()` 不再提及。运行期 `[note: ...]` 软提醒保持不变。
- **文件禁令收窄**：按作用对象而非 flag 划界——禁 `find`、`ls`、`git ls-files`、对任何文件或目录用 `grep`/`rg`/`git grep`、文件列表接 `| grep`、对文件用 `cat`/`head`/`tail`/`sed`/`awk`、`> file`、`cat <<EOF > file`、`node -e`/`python -c` 文件读写；只放行输入不是文件或文件列表的输出过滤（`git log | grep fix`、`npm ls | grep x`）、日志重定向、喂给命令的 heredoc。只点名 `grep -r` 会让单文件 `grep -n foo a.js` 显得合规，泛写「过滤命令自身输出」会让 `git ls-files | grep` 借 git 用途过关，因此不用这两种写法。
- **guidance 保留一句强禁令**：路由条写成「找文件、读改文件用专用工具；NEVER use `<tool>` for that（含 `git grep`、`git ls-files | grep`）」，不展开细节；`TOOL_BASH` 段对工具选择权重高，降成陈述句会削弱约束。
- **用原因替代部分禁令**：`head`/`tail` 条改为说明「未开 pipefail 时管道退出码取最后一段，`npm test | tail` 会报 0」；前台条说明超时杀整个进程树，服务与 watcher 不会存活。
- **补可执行信息**：`script_path` 参数描述在构造时插入 `os.tmpdir()`（正斜杠）示例路径；`timeoutMs` 参数描述提示长构建/测试调大。删除模型无法据此行动的 `Verify resolved targets before delete or move`。
- **修复回退名**：`runCall` 与 `leadingCdNote` 接收注册名，提示文本不再硬编码 `win_bash`。

### 跨包契约

`DESCRIPTION` must 保留 `NEVER use this tool for file search` 字样：`dsh-default-overrides` 的 `discourageShellFileOps` 以 `/NEVER use (?:this tool|it) for file search/i` 判断是否已有同义禁令；匹配不上会追加一条更宽的旧式禁令，抵消本次收窄。

## Alternatives considered

### Why not 只删重复、保留原禁令范围？

改动最小、零行为风险，原禁令也确实压住了 `grep ...; sed -n` 式复合查看。但字面禁掉管道过滤与 heredoc 会让模型在 `git log | grep`、`git commit -F -` 等合法场景绕路或拒做；放行清单用具体例子划界，模型更容易区分「读文件」与「处理命令输出」。

### Why not 把临时目录写进 guidance 而不是参数描述？

guidance 本来就在 `apply()` 动态生成，放那里零改签名。但 `script_path` 是工具契约，按本次分工应留在工具侧；模型填该参数时读的就是参数描述，放在那里离使用点最近。

## Consequences

- **收益**：`DESCRIPTION` 由 1815 字符降到 1430，guidance 去掉与工具契约重复的四条；禁令边界更清楚，临时脚本首次就能落在可用路径；回退名下软提醒名称正确。
- **代价**：放行清单让「重定向写文件」与「日志重定向」的边界依赖模型判断，仍属提示词引导而非硬拦截；`cd` 禁令出现次数减少，若实测回潮需回看 [禁用 Shell 文件操作](2026-12-01-forbid-shell-file-ops-in-win-bash-prompt.md) 中强化 `cd` 禁令的原始动机。
- **后续部分取代**：`DESCRIPTION` 已移除 `Fine: grep` 正面示例、`guidance()` 已去掉 `pwsh` 优先级对比并将文件禁令前置强化，同时新增运行期非阻塞 `[note: ...]` 提醒，详见 [强化 win_bash 文件禁令并增加运行期非阻塞提醒](2026-12-01-reinforce-file-op-ban-and-add-soft-note.md)；本篇关于职责边界、`NEVER use this tool for file search` 跨包匹配契约、`script_path` 临时目录示例与回退名修复仍然成立。
- **验证**：`npm test` 断言 `DESCRIPTION` 保留跨包匹配字样、按对象禁 `grep`/`rg`/`git grep` 且不再出现 `grep -r`、放行示例存在；guidance 含 `NEVER use <tool> for that` 且不再出现 `cd <dir>`/`head`/`spillPath`/`script_path`/`Foreground`；`script_path` 描述含临时目录示例；回退名 `bash` 下软提醒使用 `bash`。未在真实 Windows + DSH 会话中观测模型行为变化。
