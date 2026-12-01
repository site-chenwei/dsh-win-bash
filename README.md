# dsh-win-bash

在 Windows 上给 DeepSeek Harness 增加一个真正的 GNU bash 工具，避免模型把 PowerShell 语法当 bash 写。

DSH 自带的 `bash` 执行器只支持 POSIX（`@deepseek-ai/dsh-bash-local` 把 bash 路径写死），Windows 预设里 `tool-bash` 是按平台禁用的，所以 Windows 会话默认只有 `pwsh`。这个 bundle 不改宿主、不碰配置，只做一件事：注册一个 `win_bash` 工具，通过 `ctx.subprocess` 调 Git Bash，工作目录和文件系统与其它工具看到的是同一个。

## 边界（先看这条）

**只支持 `danger-full-access` 会话。** 受限沙箱下 Windows 给子进程的是 `WRITE_RESTRICTED` + Low integrity 令牌，MSYS 的 signal pipe 起不来（`couldn't create signal pipe, Win32 error 5`）。本包不携带 Niubash 载荷、也不做 IPC 代理，所以：

- 完全权限会话：正常执行；
- 其它模式（或宿主未注册 `sandboxPolicy` / 无法确认策略为 `danger-full-access` 时）：工具照常出现在工具列表里，但每次调用返回 `status: failed`、`failure.code: EXECUTOR_UNAVAILABLE`，**不会**在不带沙箱的情况下裸跑。

`pwsh` 不会被隐藏。找不到 bash 时插件不注册工具，改为发布一段 `win_bash is unavailable` 的系统提示词，模型会知道该走 pwsh；受限会话下则返回上面那条 `EXECUTOR_UNAVAILABLE`。

## 安装

要求：Windows 10/11、已安装 [Git for Windows](https://git-scm.com/download/win)（或任意 MSYS2 的 `bash.exe`）、DSH 桌面端。

在 Windows 上三选一：

1. **npm**（推荐）：

   ```powershell
   dsh plugin --profile desktop add @chenwei116057/dsh-win-bash
   ```

2. **界面**：Plugins → Add plugin → 选择本目录（本地目录安装）。
3. **挂本地目录**（开发时用，改完重载即生效）：

   ```powershell
   dsh plugin --profile desktop add link:D:\path\to\dsh-win-bash
   ```

装完在 Plugins 里应该看到 `@chenwei116057/dsh-win-bash`（本地目录安装则显示目录名），日志里有一行：

```
dsh-win-bash: registered "win_bash" -> C:\Program Files\Git\bin\bash.exe (well-known).
```

工具名固定为 `win_bash`，不会去抢宿主自己的 `bash`；只有 `win_bash` 已被别的插件占用时才退回 `bash`，并在日志里说明。

## 配置

配置只写在 profile 的 `cordis.patch.yml` 里（`%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`）——插件管理页不会出现「配置」按钮：那个按钮由客户端槽位 `plugins.row.config` 驱动，需要客户端 UI 插件注册对应键，本包只有服务端入口。手改下面这一条即可，`id` 保持 `win-bash`、**不要带 `name`**（带了就变成新增条目而不是覆盖）：

```yaml
- id: win-bash
  config:
    bashPath: 'C:\Program Files\Git\bin\bash.exe'
    timeoutMs: 120000
    extraGuidance: ''
```

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `bashPath` | string | 空 | 显式指定 `bash.exe`。**配了就只认它**，路径不存在会直接不注册并打日志，不会偷偷换成别的安装。`C:\Windows\System32\bash.exe`（WSL 启动桩）会被明确拒绝。 |
| `timeoutMs` | number | `120000` | 默认超时，超过 `600000` 会被裁剪到上限。单次调用可以用参数覆盖。 |
| `extraGuidance` | string | 空 | 追加到系统提示词的额外路由说明，比如团队自己的构建约定。 |

**写错会怎样**：插件的 `Config` schema 在加载前校验，未知键（`bashpath`）、类型不对（`timeoutMs: "120000"`）都会让该条目不激活，日志里是 `invalid config: … unknown config key "bashpath"; accepted keys are bashPath, timeoutMs, extraGuidance.`。schema 只管类型；`bashPath` 是否真实存在、`timeoutMs` 的上限裁剪放在运行期，前者不注册并发布 `bash is unavailable` 段落，后者打一行 warn 说明被裁到多少。

配完重启 DSH（或让 Loader 重载该条目），日志里出现 `registered "win_bash" -> <路径> (config)` 才算配置生效——尾部的 `(config)` 表示用的是你配的路径，`(well-known)` / `(PATH)` 表示还在自动探测。

不配 `bashPath` 时按顺序探测：`%ProgramFiles%\Git\bin\bash.exe`、`%ProgramFiles%\Git\usr\bin\bash.exe`、`%ProgramFiles(x86)%`、`%LOCALAPPDATA%\Programs\Git`、Scoop（优先真实路径 `apps\git\current\bin\bash.exe`，再查 `shims\bash.exe`）、Chocolatey、`C:\msys64` 等，最后扫 `PATH`（自动去除目录引号，若包含 `Git\cmd` 还会顺带探测同级 `..\bin\bash.exe`）。

## 工具行为

- 每次调用是一个新 shell，默认直接在会话工作区启动，严禁在 `command` 开头拼接 `cd <目录> &&` 或 `cd <目录>;`；切换目录用 `workdir` 参数。若仍以 `cd <目录> &&` / `;` 开头，命令照常执行但会在输出末尾附带非阻塞 `[note: ...]` 提醒以纠正后续轮次。
- 仅用于构建、测试、git、包管理等没有专用工具的 CLI 任务；**禁止**在存在 `glob`、`grep`、`read`、`edit`、`write` 时用它做文件检索、内容检索或读写文件（`find`/`ls`/`git ls-files`、对任何文件或目录用 `grep`/`rg`/`git grep`、文件列表接 `| grep`、对文件用 `cat`/`head`/`tail`/`sed`/`awk`、`> file`/`cat <<EOF > file` 或 `node -e`/`python -c` 文件读写），需要多路径/多模式查询时应并行调用多个 `glob`/`grep`/`read`。日志重定向（`make > build.log 2>&1`）、喂给命令的 heredoc（`git commit -F - <<'EOF'`）不在禁止之列。若以管道头部直接调用 `ls`/`find`/`git ls-files`/`grep`/`rg`/`git grep`/`cat`/`head`/`tail`/`sed`/`awk` 或含文件 I/O 的 `node -e`/`python -c`，命令仍照常执行但会在输出末尾附带非阻塞 `[note: ...]` 提醒以纠偏。
- 提示词分工：工具 `description` 与参数描述只写本工具契约（语法、工作目录、生命周期、输出、结果标记）；`dsh-win-bash:guidance` 段只写 `win_bash` 适用范围、与专用文件工具的分工及 MSYS 路径坑，不再包含与 `pwsh` 的优先级对比，也不重复工具契约。
- 路径优先用相对路径或正斜杠 Windows 路径（`D:/repo`），因为原生 Windows CLI（`node`、`python` 等）不识别 `/d/repo`；向原生程序传 `/` 开头参数时按需加 `MSYS_NO_PATHCONV=1`。
- `workdir` 与 `script_path` 均接受 `D:/repo`、`/d/repo`、`/cygdrive/d/repo`、UNC 路径；相对路径分别按会话工作区与 `workdir` 解析。**无盘符的 `/tmp`、盘符相对路径 `D:child` 会被拒绝**，否则会静默落到别的盘上执行。
- `command` 与 `script_path` 二选一。命令行超过 30000 字符会提示改用 `script_path`（Windows 命令行上限 32767）；脚本较长或含 heredoc、反斜杠、嵌套引号、非 ASCII 时，先用 `write` 落盘到仓库外的临时目录（参数描述会给出本机 `os.tmpdir()` 示例路径）再传 `script_path`。
- **未知参数及错误类型直接拒绝**并列出可接受的参数名。宿主对普通 tool definition 只校验 `output.schema`，不校验 `parameters`，未声明的键会被静默丢弃——`run_in_background` 被吞掉就等于前台跑满整个超时，所以这里自己拦（`run_in_background`、`sandbox_permissions`、`justification` 另有专门提示）。
- 输出：stdout 原样，stderr 单独一段；超过 64KB 自动截断为尾部片段并给出 `spillPath`（截断时可用 `read` 查看），不要把构建/测试/`git status` 管道送入 `head`/`tail`，否则会掩盖上游失败退出码并丢掉关键行。退出码以 `[exit code: N]` 结尾，非零不算工具失败。
- `status` 只在干净退出（exit code 0、无超时、无信号、无引擎错误）时是 `completed`，其余都是 `failed`——超时也会让 exit code 0 的调用算 `failed`。
- 没有产生命令结果或运行异常时返回 `failure: { code, message, effectState, retry, nextAction? }`，渲染成 `[CODE; effects: none; retry: after-input-change] 原因`。`effectState: unknown` 表示命令可能已经启动或动过文件系统（如运行中被取消、输出流读取失败），重试前先确认副作用；`retry: never` 表示原样重试没有意义。
- 前台执行：没有 `run_in_background`、没有 job id；服务器、watch 进程会占住这次调用直到 `timeoutMs`，随后连同进程树被终止，不会在调用后存活。
- 终端卡片：`presentCall` 拿命令首行当标题（多行命令带 `...`），带上 `description` 和 `cwd`；`presentResult` 把输出和退出码交给 UI 画 exit pill（若 exit code 0 但已超时，则投影为 `TIMEOUT` 避免误显成功），UI 不支持时回落到上面的文本块。
- 超时会终止整个进程树（`graceMs = 3s`），并标注 `[timed out after Nms]`。
- 环境变量固定覆盖 `TERM=dumb`、`NO_COLOR=1`、`PAGER=cat`、`GIT_PAGER=cat`、`GIT_TERMINAL_PROMPT=0`、`LC_ALL=C.UTF-8`，其余继承宿主（宿主负责先清洗凭据）。
- spill 文件写在系统临时目录，宿主不按时间回收，长跑任务要自己清。

## 验证清单（Windows 实机）

装好后开一个 **完全权限** 会话，依次验证：

1. `command: 'uname -s; echo $BASH_VERSION; pwd'` → 形如 `MINGW64_NT-10.0-…` 和 `5.2.x`，`pwd` 是会话工作区。
2. `workdir: 'D:/repo'` 与 `workdir: '/d/repo'` 指向同一目录。
3. `workdir: '/tmp'` → 明确报 "drive-less path"。
4. `command: 'sleep 5'`, `timeoutMs: 1000` → 1 秒左右结束，带 `[timed out after 1000ms]`。
5. 中文输出：`echo 中文` 不乱码；`printf` 混合 stderr 时两段分开。
6. 切到工作区写入（workspace-write）会话再调 → 返回 `runs only in danger-full-access`，命令没有执行。
7. 在 `cordis.patch.yml` 里把 `bashPath` 改成一个不存在的路径并重载 → 插件不注册，日志指出路径，系统提示词里出现 `win_bash is unavailable` 一节。
8. `command: 'echo hi'` 同时带 `run_in_background: true` → 返回 `[INVALID_ARGUMENT; effects: none; retry: after-input-change] unknown argument: run_in_background…`，命令没有执行。
9. 终端卡片：这次调用显示为 terminal 卡，标题是命令首行；完成后 exit code 胶囊显示真实退出码（`status: failed` 但 exit code 2 时显示 2）。
10. 把配置键名故意写成 `bashpath` 并重载 → 条目不激活，日志给出 `invalid config: … unknown config key "bashpath"; accepted keys are bashPath, timeoutMs, extraGuidance.`

## 未验证 / 已知限制

- 没有在 Windows 实机上跑过；`ctx.subprocess`、`tools.register`、`systemPrompt.section` 的用法来自本机 DSH 0.2.2 源码与 dsh-ops 的同类实现，执行路径需要在上面清单里实机确认。
- 结果契约（`status`、`failure`、`presentCall`、`presentResult`）已对安装的 DSH 0.2.2-rc.3 跑过 `assertSupportedJsonSchema` 与 `validateJsonSchemaValue`，但**终端卡片的实际渲染**和 Windows 上的真实 spawn 路径仍未实机验证。
- 测试里 spawn 之后的路径靠 stub 覆盖（`fs.statSync` 与假 subprocess handle），真机上的超时、信号、spill 行为只能靠上面的清单确认。
- 不支持后台任务（`run_in_background` 会被明确拒绝）、不隐藏 `pwsh`、不做受限沙箱兼容。
- 每次调用都重新解析 `bashPath` 吗？不——解析在插件加载时做一次，改配置需要重载插件。
