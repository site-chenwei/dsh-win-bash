# Agent Note: 加固 win_bash 沙箱/路径/超时边界并精简提示词契约

Status: implemented

## Problem

在完成 `win_bash` 契约化与禁令提示之后，代码审查暴露出几类隐蔽边界与提示词工程问题：

1. **沙箱边界 fail-open**：`refuseUnlessFullAccess` 在 `sandboxPolicy` 服务缺失或 `resolve()` 返回 `undefined` 时直接放行，违背「仅在已验证的 `danger-full-access` 下执行」边界。
2. **路径与参数校验不对称**：`toWindowsPath('/d')` 返回无斜杠的 `'D:'` 并被误判为盘符相对路径；`assertScript` 未拒绝 `/tmp/a.sh`、未捕获 `fs.statSync` 异常；`timeoutMs: 0.5` 被向下取整成 `0`；非字符串参数或空 `script_path` 与 `command` 同传时会被静默忽略。
3. **子进程生命周期状态失真**：`AbortSignal.timeout` 在命令提前结束后不释放定时器，且 `done` settle 与超时点存在竞态；运行中被 `exec.signal` 取消时会落入 `SUBPROCESS_ERROR` 或普通非零退出；`readStream` 吞掉读取异常违背 `SUBPROCESS_ERROR` 契约；超时且退出码为 `0` 时 `presentationMeta` 仍投影 `exitCode: 0`。
4. **Windows 探测与非交互环境缺失**：仅靠 `Git\cmd` 入 `PATH` 的自定义盘安装与带引号 `PATH` 项无法命中；Scoop 先走 `shims\bash.exe` 易发生二次参数转义；`LC_MESSAGES=C` 会被宿主的 `LC_ALL` 覆盖，且缺少 `GIT_TERMINAL_PROMPT=0` 防止 Git 凭据弹窗挂死。
5. **Schema 与系统提示词冗余且存在误导**：`DESCRIPTION`（单段长文）与 `guidance()` 大段逐字重复；`PARAMETERS.timeoutMs` 硬编码 `120000`；提示词强推 `/d/repo` 导致模型在调原生 Windows CLI 时因 `/d/repo` 不被识别而报错；`unavailable()` 仍残留旧名 `bash`。

## Decision

1. **Fail-closed 沙箱门禁**：`refuseUnlessFullAccess` 要求 `sandboxPolicy.resolve` 可调用且明确返回 `mode === 'danger-full-access'`，否则一律以 `EXECUTOR_UNAVAILABLE` 拒绝；`apply()` 在缺少 `sandboxPolicy` 或命中的是裸 `usr\bin\bash.exe` 时记录 `warn` 日志。
2. **统一路径、类型与超时校验**：
   - `toWindowsPath` 对 `/d`、`/cygdrive/d` 补齐根斜杠（`D:/`）。
   - 提取 `resolveWindowsPath` 统一服务 `workdir` 与 `script_path`，`assertScript` 捕获 `statSync` 系统错误转为 `CallArgumentError`，并在 `argv` 中以 `[bash, '--', script]` 传参。
   - `clampTimeout` 与 `runCall` 要求 `Math.floor(timeoutMs) >= 1`；`assertKnownArguments` 与 `readSource` 对称校验各参数类型、`script_path` 非空及未知参数（保留专项提示并始终附带 `accepted arguments`）。
3. **子进程定时器、取消与流异常如实上报**：
   - `spawnBash` 改用 `AbortController` + `setTimeout`（`unref` 并在 `finally` 中 `clearTimeout`），用明确标志区分超时与外部取消。
   - 运行中被 `exec.signal` 中断且非干净退出时返回 `CANCELLED`（`effectState: 'unknown', retry: 'never'`），与 [结果契约](../architecture/2026-11-16-bash-result-contract.md) 保持一致。
   - `readStream` 捕获 `readFrom(0)` 异常并返回错误文本，并入 `SUBPROCESS_ERROR`（`effectState: 'unknown'`）。
   - 终端卡片：`callTitle` 对多行命令附加 `...`；`presentationMeta` 在 `timedOut && exitCode === 0` 时将胶囊投影为 `signal: 'TIMEOUT'`、`exitCode: null`。
4. **Windows 探测与非交互环境加固**：
   - `wellKnownCandidates` 优先探测 Scoop 真实路径 `apps\git\current\bin\bash.exe` 再回落 `shims\bash.exe`，并读取 `SCOOP` / `ProgramData`；`pathCandidates` 剥离 `PATH` 首尾引号并对 `*\\cmd` 目录顺带探测 `..\bin\bash.exe` 与 `..\usr\bin\bash.exe`；`isWslBashLauncher` 补充 `SysWOW64` 与 `windir`。
   - `SHELL_ENV` 设为 `LC_ALL: 'C.UTF-8'` 与 `GIT_TERMINAL_PROMPT: '0'`。
5. **工具 Schema 与提示词去重纠偏**：
   - `DESCRIPTION` 改为结构化短条目，突出禁用红线与截断后用 `read` 查 `spillPath`，去掉与 `guidance()` 逐字重复的样板句。
   - `guidance()` 聚焦跨工具路由、优先相对路径或 `D:/repo`、原生 Windows 工具的 `MSYS_NO_PATHCONV=1` 用法，并延续 [禁止 Shell 文件操作](./2026-12-01-forbid-shell-file-ops-in-win-bash-prompt.md) 的三项收紧规则。
   - `buildParameters(settings)` 使 `timeoutMs` 为 `integer` 并反映配置的默认值，`script_path` 注明支持相对路径与拒绝 `/tmp`；`unavailable()` 同步更新为 `win_bash`。

## Alternatives considered

- **缺失 `sandboxPolicy` 时继续 fail-open 放行**：在测试或非标宿主下更省事，但一旦桌面端未及时注册 `sandboxPolicy` 就会在受限意图下裸跑子进程，违反「宁可拒跑也不越权」原则，故改为 fail-closed。
- **全局设置 `MSYS_NO_PATHCONV=1`**：能一劳永逸消除原生 CLI 参数转换问题，但会破坏脚本里把 `/d/repo` 或 `/dev/null` 当参数传给 MSYS 工具的行为，因此改为在 `guidance()` 中提示按单条命令前缀按需使用。
- **在 `SHELL_ENV` 中额外强制 `PYTHONUTF8=1` 等语言特定变量**：可缓解部分脚本 GBK 乱码，但可能改变用户已有 Python 项目在 Windows 上的默认编码行为，暂仅设置 POSIX 标准 `LC_ALL=C.UTF-8`。
- **继续保留 `DESCRIPTION` 与 `guidance()` 逐字重复**：对模型注意力覆盖有一定冗余保险，但每轮白白多消耗数百 token 且核心禁令埋在单段正文中间；拆成结构化条目后既省 token 又提升关键禁令显著性。

## Consequences

- **收益**：消除 fail-open 沙箱漏洞、`/d` 与 `script_path` 路径误判、定时器泄漏、运行中取消/读流异常误分类与 `timeoutMs: 0` 边界问题；扩大自定义盘 Git for Windows 探测命中率；降低提示词冗余并避免模型在原生工具上误用 `/d/repo`。
- **代价**：`unavailable()` 段落标题与文案从 `bash` 改为 `win_bash`；对未注册 `sandboxPolicy` 的测试桩或自定义宿主必须显式提供 `sandboxPolicy.resolve` 才会执行。
- **验证与未覆盖**：新增并运行 `test/plugin.test.mjs` 全部单测、`write-notes-like-deepseek` 校验脚本及 `npm pack --dry-run`；Windows 实机上的 `PATH` 探测、`GIT_TERMINAL_PROMPT=0` 与 `LC_ALL=C.UTF-8` 行为仍需按 `README.md` 清单实机确认。
