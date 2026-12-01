/**
 * dsh-win-bash — a GNU bash tool for DeepSeek Harness on Windows.
 *
 * DSH's host bash executor is POSIX-only (`@deepseek-ai/dsh-bash-local` hardcodes
 * the binary) and the Windows presets disable `tool-bash`, so a Windows agent
 * otherwise only has `pwsh`. This bundle registers a second, independent tool
 * that runs Git Bash (MSYS2) through `ctx.subprocess`, over the same Windows
 * filesystem the other tools see.
 *
 * Scope: `danger-full-access` only. A restricted Windows token cannot give an
 * MSYS child its signal pipe (`couldn't create signal pipe, Win32 error 5`), and
 * this bundle carries no Niubash payload or IPC shim to work around that. Every
 * call re-checks the session's sandbox policy and refuses instead of running
 * unconfined.
 *
 * A call that never produces a command result reports it as data — `status` plus
 * a `failure` carrying `code`/`effectState`/`retry` — instead of throwing, because
 * a thrown error loses the reason and does not satisfy `output.schema`.
 *
 * @module dsh-win-bash
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-win-bash'
export const inject = ['tools', 'subprocess', 'systemPrompt']

/**
 * Registered tool name. `win_bash` first so this tool never shadows the host's own
 * `bash`; `bash` stays as the last resort when `win_bash` is taken by another plugin.
 */
const TOOL_NAME = 'win_bash'
const FALLBACK_TOOL_NAME = 'bash'
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const GRACE_MS = 3_000
const MAX_OUTPUT_BYTES = 64 * 1024
const MAX_SPILL_BYTES = 64 * 1024 * 1024
/** Windows CreateProcess rejects longer command lines; stay well inside the limit. */
const MAX_COMMAND_LENGTH = 30_000
const FULL_ACCESS = 'danger-full-access'

/** Environment overrides that keep MSYS output readable and pipe-friendly. */
const SHELL_ENV = Object.freeze({
  TERM: 'dumb',
  NO_COLOR: '1',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C.UTF-8',
})

/** Row-config keys this plugin accepts. A misspelled key is an error, not a no-op. */
const SETTING_KEYS = ['bashPath', 'timeoutMs', 'extraGuidance']

/**
 * Row-config schema. Cordis validates it before `apply()` runs, so a wrong type or a
 * misspelled key fails the load instead of silently reverting to auto-detection.
 * Only shapes are checked here: range clamping and path resolution belong to
 * `normalizeSettings` and `resolveBash`, which see the filesystem.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-win-bash',
    /**
     * @param value - raw row config from the profile patch.
     * @returns `{ value }` when valid, `{ issues }` otherwise.
     */
    validate(value) {
      if (value === undefined || value === null) return { value: {} }
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'config must be an object.' }] }
      }
      const raw = /** @type {Record<string, unknown>} */ (value)
      const issues = []
      for (const key of Object.keys(raw)) {
        if (SETTING_KEYS.includes(key)) continue
        issues.push({ message: `unknown config key "${key}"; accepted keys are ${SETTING_KEYS.join(', ')}.`, path: [key] })
      }
      if (raw.bashPath !== undefined && typeof raw.bashPath !== 'string') {
        issues.push({ message: 'bashPath must be a string.', path: ['bashPath'] })
      }
      if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs))) {
        issues.push({ message: 'timeoutMs must be a finite number.', path: ['timeoutMs'] })
      }
      if (raw.extraGuidance !== undefined && typeof raw.extraGuidance !== 'string') {
        issues.push({ message: 'extraGuidance must be a string.', path: ['extraGuidance'] })
      }
      return issues.length > 0 ? { issues } : { value: raw }
    },
  },
}

/**
 * Tool-local contract: syntax, working directory, lifetime, output, results.
 * Routing between bash and the file tools lives in `guidance()` only.
 * Keep the phrase `NEVER use this tool for file search`: dsh-default-overrides'
 * `discourageShellFileOps` matches it to skip appending its own broader ban.
 */
const DESCRIPTION = [
  'Run a command in GNU bash (Git Bash / MSYS2) on Windows and return stdout/stderr. Bash syntax, not PowerShell ($VAR, $(cmd), \'...\' quoting).',
  '- Working directory: every call is a fresh shell that starts in the session workspace. Run `git status`, NEVER `cd D:/repo && git status`; pass `workdir` to run elsewhere.',
  '- NEVER use this tool for file search, content search, or reading/writing/editing files when the glob, grep, read, edit, and write tools are available: no find, ls, `git ls-files`, grep/rg/`git grep` on any file or directory, file listings piped into grep, cat/head/tail/sed/awk on files, `> file`, `cat <<EOF > file`, or node -e/python -c file I/O (issue parallel glob/grep/read calls instead of chaining shell commands). Fine: log redirects (`make > build.log 2>&1`), heredocs fed to a command (`git commit -F - <<\'EOF\'`).',
  '- Foreground only: when `timeoutMs` expires the whole process tree is killed, so servers and watchers started here do not survive the call.',
  '- Output: long stdout/stderr keeps its tail and reports a `spillPath`; read that file with the read tool. Do not pipe into head/tail: without pipefail a pipeline returns its last command\'s exit code, so `npm test | tail` reports 0 even when tests fail.',
  '- Results: `[exit code: N]` is the command\'s own result, not a tool failure. `[CODE; effects: ...; retry: ...]` means the command produced no result; check `effects` before retrying.',
].join('\n')

const STREAM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'truncated'],
  properties: {
    text: { type: 'string' },
    truncated: { type: 'boolean' },
    spillPath: { type: 'string' },
  },
}

/** Why a call produced no command result, and what the model may do next. */
const FAILURE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['code', 'message', 'effectState', 'retry'],
  properties: {
    code: {
      type: 'string',
      enum: ['INVALID_ARGUMENT', 'CANCELLED', 'EXECUTOR_UNAVAILABLE', 'SPAWN_FAILED', 'SUBPROCESS_ERROR', 'INTERNAL_ERROR'],
    },
    message: { type: 'string' },
    effectState: { type: 'string', enum: ['none', 'unknown'] },
    retry: { type: 'string', enum: ['never', 'after-input-change'] },
    nextAction: { type: 'string' },
  },
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'exitCode', 'signal', 'timedOut', 'timeoutMs', 'stdout', 'stderr'],
  properties: {
    status: { type: 'string', enum: ['completed', 'failed'] },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    timedOut: { type: 'boolean' },
    timeoutMs: { type: 'number' },
    stdout: STREAM_SCHEMA,
    stderr: STREAM_SCHEMA,
    failure: FAILURE_SCHEMA,
    note: { type: 'string' },
  },
}

/**
 * Arguments this tool reads. A plain tool definition gets only `output.schema`
 * validated and receives the model's arguments untouched, so an undeclared key is
 * dropped silently; a swallowed `run_in_background` would run the command in the
 * foreground for its whole timeout.
 */
const KNOWN_ARGUMENTS = ['description', 'command', 'script_path', 'workdir', 'timeoutMs']

/**
 * Build the parameter schema for the current settings so `timeoutMs` reflects the
 * configured default rather than a hardcoded value.
 * @param settings - normalized settings.
 * @returns JSON Schema for tool parameters.
 */
function buildParameters(settings) {
  const defaultTimeout = settings?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const tempDir = os.tmpdir().replaceAll('\\', '/')
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      description: {
        type: 'string',
        description: 'Clear active-voice description of this command, 5–10 words.',
      },
      command: {
        type: 'string',
        description: 'Bash command to run. NEVER start with `cd <dir> &&` or `cd <dir>;`: the shell already starts in `workdir`. Provide exactly one of command and script_path.',
      },
      script_path: {
        type: 'string',
        description: `Path to an existing bash script, for long or quoting-heavy scripts (heredocs, backslashes, nested quotes, non-ASCII). Write it outside the repo, e.g. ${tempDir}/dsh-run.sh; drive-less POSIX paths like /tmp/a.sh are rejected. Also accepts D:/repo/run.sh, /d/repo/run.sh, or a path relative to workdir. Provide exactly one of command and script_path.`,
      },
      workdir: {
        type: 'string',
        description: 'Directory to run in; omit for the session workspace. Accepts D:/repo, /d/repo, or a relative path; drive-less POSIX paths such as /tmp are rejected.',
      },
      timeoutMs: {
        type: 'integer',
        description: `Kill the whole process tree after this many milliseconds. Defaults to ${defaultTimeout}; capped at ${MAX_TIMEOUT_MS}. Raise it for long builds or test suites.`,
      },
    },
  }
}

/** Argument errors that are reported to the model as a clean refusal, not a crash. */
class CallArgumentError extends Error {}

/** The session cannot run bash at all, so retrying the same call is pointless. */
class UnavailableError extends Error {}

/**
 * Register the bash tool for this profile.
 * @param ctx - the plugin context.
 * @param config - the row config: `{ bashPath, timeoutMs, extraGuidance }`.
 */
export function apply(ctx, config) {
  if (process.platform !== 'win32') {
    ctx.logger?.info?.(`dsh-win-bash: Windows-only plugin, inactive on ${process.platform}.`)
    return
  }

  const settings = normalizeSettings(config, ctx)
  const resolved = resolveBash(settings)
  if (resolved.error !== undefined) {
    ctx.logger?.warn?.(`dsh-win-bash: ${resolved.error}`)
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'dsh-win-bash:unavailable',
      order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
      interpolate: false,
      text: unavailable(resolved.error),
    }))
    return
  }

  let toolName
  for (const candidate of [TOOL_NAME, FALLBACK_TOOL_NAME]) {
    try {
      const dispose = ctx.tools.register(createDefinition(ctx, resolved.file, settings, candidate))
      ctx.effect(() => dispose)
      toolName = candidate
      break
    } catch (error) {
      ctx.logger?.warn?.(`dsh-win-bash: cannot register "${candidate}": ${errorMessage(error)}`)
    }
  }
  if (toolName === undefined) return

  if (ctx.get?.('sandboxPolicy') === undefined) {
    ctx.logger?.warn?.('dsh-win-bash: sandboxPolicy service is not registered; calls will be refused until full access can be verified.')
  }
  if (/[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(resolved.file)) {
    ctx.logger?.warn?.(`dsh-win-bash: resolved raw MSYS binary (${resolved.file}); non-login shells may lack /usr/bin ahead of System32 unless PATH is configured. Prefer Git\\bin\\bash.exe.`)
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'dsh-win-bash:guidance',
    order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
    interpolate: false,
    text: guidance(toolName, settings),
  }))
  ctx.logger?.info?.(`dsh-win-bash: registered "${toolName}" -> ${resolved.file} (${resolved.source}).`)
}

/**
 * Normalize and validate the row config. Invalid values are reported and replaced
 * by defaults rather than preventing the tool from loading.
 * @param config - raw row config.
 * @param ctx - plugin context, used for warnings.
 * @returns frozen settings.
 */
function normalizeSettings(config, ctx) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const timeoutMs = clampTimeout(raw.timeoutMs, ctx)

  let bashPath
  if (raw.bashPath !== undefined && raw.bashPath !== null) {
    if (typeof raw.bashPath !== 'string') {
      ctx.logger?.warn?.('dsh-win-bash: bashPath must be a string; ignoring it.')
    } else {
      const trimmed = raw.bashPath.trim()
      if (trimmed !== '') bashPath = trimmed
    }
  }

  let extraGuidance = ''
  if (typeof raw.extraGuidance === 'string') extraGuidance = raw.extraGuidance.trim()

  return Object.freeze({ bashPath, timeoutMs, extraGuidance })
}

/**
 * Clamp one timeout to the supported range.
 * @param value - requested milliseconds.
 * @param ctx - plugin context, used for warnings.
 * @returns a positive integer within the supported range.
 */
function clampTimeout(value, ctx) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.floor(value) < 1) {
    ctx?.logger?.warn?.(`dsh-win-bash: ignored invalid timeoutMs ${JSON.stringify(value)}.`)
    return DEFAULT_TIMEOUT_MS
  }
  const floored = Math.floor(value)
  const clamped = Math.min(floored, MAX_TIMEOUT_MS)
  if (clamped !== floored) {
    ctx?.logger?.warn?.(`dsh-win-bash: timeoutMs capped at ${MAX_TIMEOUT_MS}.`)
  }
  return clamped
}

/**
 * Resolve the bash executable. An explicit `bashPath` is authoritative: when it
 * is unusable the tool does not fall back to a different installation.
 * @param settings - normalized settings.
 * @param env - environment to read install locations from.
 * @param platform - target platform.
 * @returns `{ file, source }` or `{ error }`.
 */
export function resolveBash(settings = {}, env = process.env, platform = process.platform) {
  const configured = typeof settings.bashPath === 'string' ? settings.bashPath.trim() : ''
  if (configured !== '') {
    const file = path.win32.normalize(configured)
    if (!isFile(file)) return { error: `bashPath is not an existing file: ${file}` }
    if (isWslBashLauncher(file, env, platform)) {
      return { error: `bashPath points at the WSL launcher, not Git Bash: ${file}` }
    }
    return { file, source: 'config' }
  }

  if (platform !== 'win32') return { error: `no bash resolver for platform ${platform}` }

  for (const file of wellKnownCandidates(env)) {
    if (isFile(file) && !isWslBashLauncher(file, env, platform)) return { file, source: 'well-known' }
  }
  for (const file of pathCandidates(env)) {
    if (isFile(file) && !isWslBashLauncher(file, env, platform)) return { file, source: 'PATH' }
  }
  return {
    error: 'no Git Bash found. Install Git for Windows, or set bashPath to its bin\\bash.exe.',
  }
}

/**
 * Probe Git for Windows and common MSYS distributions, best first.
 * @param env - environment to read.
 * @returns candidate executable paths.
 */
export function wellKnownCandidates(env = process.env) {
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files'
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const localAppData = env.LOCALAPPDATA ?? env.LocalAppData ?? ''
  const userProfile = env.USERPROFILE ?? ''
  const scoopRoot = env.SCOOP ?? (userProfile === '' ? '' : path.win32.join(userProfile, 'scoop'))
  const programData = env.ProgramData ?? env.PROGRAMDATA ?? 'C:\\ProgramData'

  const candidates = [
    path.win32.join(programFiles, 'Git', 'bin', 'bash.exe'),
    path.win32.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    path.win32.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    localAppData === '' ? '' : path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
    scoopRoot === '' ? '' : path.win32.join(scoopRoot, 'apps', 'git', 'current', 'bin', 'bash.exe'),
    scoopRoot === '' ? '' : path.win32.join(scoopRoot, 'shims', 'bash.exe'),
    path.win32.join(programData, 'chocolatey', 'bin', 'bash.exe'),
    'C:\\tools\\msys64\\usr\\bin\\bash.exe',
    'C:\\msys64\\usr\\bin\\bash.exe',
  ]
  return dedupe(candidates.filter(candidate => candidate !== ''))
}

/**
 * Read `PATH` for a Git for Windows bin directory (including sibling `..\bin`
 * when only `Git\cmd` is on `PATH`).
 * @param env - environment to read.
 * @returns candidate executable paths.
 */
export function pathCandidates(env = process.env) {
  const value = env.Path ?? env.PATH ?? ''
  const entries = value.split(path.win32.delimiter)
    .map(entry => entry.trim().replace(/^"+|"+$/g, '').trim())
    .filter(entry => entry !== '')
  return dedupe(entries.flatMap(entry => {
    const direct = path.win32.join(entry, 'bash.exe')
    if (path.win32.basename(entry).toLowerCase() !== 'cmd') return [direct]
    return [
      direct,
      path.win32.join(entry, '..', 'bin', 'bash.exe'),
      path.win32.join(entry, '..', 'usr', 'bin', 'bash.exe'),
    ]
  }))
}

/**
 * Reject the WSL launcher. `System32\bash.exe` and its Store alias look like a
 * usable bash but execute the command inside a Linux distribution, over a
 * different filesystem, without saying so.
 * @param file - candidate executable.
 * @param env - environment containing SystemRoot and LOCALAPPDATA.
 * @param platform - target platform.
 * @returns whether the candidate is a WSL launcher.
 */
export function isWslBashLauncher(file, env = process.env, platform = process.platform) {
  if (platform !== 'win32') return false
  const normalize = value => path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase()
  const candidate = normalize(file)
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR
  if (typeof systemRoot === 'string' && systemRoot.trim() !== '') {
    for (const relative of ['System32', 'Sysnative', 'SysWOW64']) {
      if (candidate === normalize(path.win32.join(systemRoot, relative, 'bash.exe'))) return true
    }
  }
  const aliasRoot = env.LOCALAPPDATA ?? env.LocalAppData
  return typeof aliasRoot === 'string' && aliasRoot.trim() !== ''
    && candidate === normalize(path.win32.join(aliasRoot, 'Microsoft', 'WindowsApps', 'bash.exe'))
}

/**
 * Resolve one Windows path argument (`workdir` or `script_path`) against `cwd`.
 * Accepts `D:/repo`, `/d/repo`, `/cygdrive/d/repo`, UNC paths, and relative
 * paths; rejects drive-relative (`D:child`) and drive-less POSIX (`/tmp`).
 * @param raw - trimmed path string.
 * @param cwd - base Windows directory when `raw` is relative.
 * @param field - parameter name for error messages.
 * @returns normalized absolute Windows path.
 */
function resolveWindowsPath(raw, cwd, field) {
  const candidate = toWindowsPath(raw)
  if (/^[A-Za-z]:(?![\\/])/.test(candidate)) {
    throw new CallArgumentError(`${field} is drive-relative: ${raw}. Use ${candidate[0].toUpperCase()}:\\... instead.`)
  }
  if (/^[\\/]/.test(candidate) && !candidate.startsWith('\\\\') && !/^[A-Za-z]:/.test(candidate)) {
    throw new CallArgumentError(`${field} is a drive-less path: ${raw}. Use D:/repo or /d/repo.`)
  }

  const hasBase = typeof cwd === 'string' && cwd !== ''
  if (!path.win32.isAbsolute(candidate)) {
    if (!hasBase) {
      throw new CallArgumentError(`${field} is relative and the session has no workspace directory: ${raw}`)
    }
    return path.win32.normalize(path.win32.resolve(cwd, candidate))
  }
  return path.win32.normalize(candidate)
}

/**
 * Map the model's workdir onto a Windows path. `D:/repo` and `/d/repo` both mean
 * `D:\repo`; a drive-less POSIX path has no Windows meaning and is rejected
 * instead of being resolved against whatever drive the harness happens to use.
 * @param raw - model-provided workdir, possibly empty.
 * @param cwd - authoritative session workspace.
 * @returns an absolute Windows directory path.
 */
export function resolveWorkdir(raw, cwd) {
  if (raw !== undefined && typeof raw !== 'string') {
    throw new CallArgumentError('workdir must be a string.')
  }
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') {
    if (typeof cwd !== 'string' || cwd === '') {
      throw new CallArgumentError('no workdir was given and the session has no workspace directory; pass workdir.')
    }
    return path.win32.normalize(cwd)
  }
  return resolveWindowsPath(value, cwd, 'workdir')
}

/**
 * Convert an MSYS absolute path (`/d`, `/d/repo`, `/cygdrive/d/repo`) to a drive path.
 * @param value - a path from the model.
 * @returns the drive form, or the input unchanged.
 */
function toWindowsPath(value) {
  const match = /^\/(?:cygdrive\/)?([A-Za-z])(?=\/|$)/.exec(value)
  if (match === null) return value
  const rest = value.slice(match[0].length)
  return `${match[1].toUpperCase()}:${rest === '' ? '/' : rest}`
}

/**
 * Assert that a workdir exists and is a directory. `spawn` reports a missing cwd
 * and a missing executable with the same ENOENT, so this check keeps the message
 * unambiguous.
 * @param dir - absolute directory.
 * @returns the same directory.
 */
export function assertDirectory(dir) {
  let stat
  try {
    stat = fs.statSync(dir, { throwIfNoEntry: false })
  } catch (error) {
    throw new CallArgumentError(`workdir is not accessible: ${dir} (${errorMessage(error)})`)
  }
  if (stat === undefined) throw new CallArgumentError(`workdir does not exist: ${dir}`)
  if (!stat.isDirectory()) throw new CallArgumentError(`workdir is not a directory: ${dir}`)
  return dir
}

/**
 * Build the tool definition. Kept exportable so the argument and policy paths can
 * be exercised without a live Windows host.
 * @param ctx - plugin context.
 * @param bash - resolved bash executable.
 * @param settings - normalized settings.
 * @param toolName - registered name.
 * @returns a host tool definition.
 */
export function createDefinition(ctx, bash, settings, toolName = TOOL_NAME) {
  return {
    name: toolName,
    description: DESCRIPTION,
    parameters: buildParameters(settings),
    output: {
      schema: OUTPUT_SCHEMA,
      presentationMeta,
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    presentCall,
    presentResult,
    async execute(args, exec) {
      return runCall(ctx, bash, settings, toolName, args, exec)
    },
  }
}

/**
 * Execute one bash call.
 * @param ctx - plugin context.
 * @param bash - resolved bash executable.
 * @param settings - normalized settings.
 * @param toolName - registered name, quoted back in reminders.
 * @param args - model arguments.
 * @param exec - tool run context.
 * @returns the canonical result value.
 */
async function runCall(ctx, bash, settings, toolName, args, exec) {
  const requested = args !== null && typeof args === 'object' ? args.timeoutMs : undefined
  const timeoutMs = requested === undefined
    ? settings.timeoutMs
    : (typeof requested === 'number' && Number.isFinite(requested) && Math.floor(requested) >= 1
      ? Math.min(Math.floor(requested), MAX_TIMEOUT_MS)
      : undefined)
  if (timeoutMs === undefined) {
    return failure(refusal('INVALID_ARGUMENT', 'timeoutMs must be a positive number (>= 1).'), settings.timeoutMs)
  }
  if (exec.signal?.aborted === true) {
    return failure(refusal('CANCELLED', 'the call was cancelled before it started.', { retry: 'never' }), timeoutMs)
  }

  try {
    assertKnownArguments(args)
    const source = readSource(args)
    refuseUnlessFullAccess(ctx, exec)
    const cwd = assertDirectory(resolveWorkdir(args.workdir, await sessionDirectory(ctx, exec)))
    const argv = source.command !== undefined
      ? [bash, '-c', source.command]
      : [bash, '--', toBashPath(assertScript(source.scriptPath, cwd))]
    const result = await spawnBash(ctx, argv, cwd, timeoutMs, exec)
    if (source.command !== undefined && result.failure === undefined) {
      const notes = [
        leadingCdNote(source.command, cwd, toolName),
        shellFileOpNote(source.command, toolName),
      ].filter(Boolean)
      if (notes.length > 0) return { ...result, note: notes.join(' ') }
    }
    return result
  } catch (error) {
    if (error instanceof CallArgumentError) return failure(refusal('INVALID_ARGUMENT', error.message), timeoutMs)
    if (error instanceof UnavailableError) {
      return failure(refusal('EXECUTOR_UNAVAILABLE', error.message, {
        retry: 'never',
        nextAction: 'Use pwsh for this command, or run it from a danger-full-access session.',
      }), timeoutMs)
    }
    return failure(refusal('INTERNAL_ERROR', `the bash tool failed before the command could run: ${errorMessage(error)}`, {
      effectState: 'unknown',
      retry: 'never',
      nextAction: 'This is a plugin defect; do not repeat the same call unchanged.',
    }), timeoutMs)
  }
}

/**
 * Detect a command starting with `cd <dir> && <rest>`, `cd <dir>; <rest>`, or
 * `cd <dir>\n<rest>`. Returns the unquoted target directory or `undefined`.
 * @param command - raw bash command string.
 * @returns target directory string when matched.
 */
function detectLeadingCd(command) {
  const match = /^\s*cd(?:\s+--)?\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|\r\n]+))\s*(?:&&|;|\r?\n)\s*\S/.exec(command)
  if (match === null) return undefined
  const target = (match[1] ?? match[2] ?? match[3] ?? '').trim()
  if (target === '' || target === '-') return undefined
  return target
}

/**
 * Build a non-blocking soft reminder when a command starts with `cd <dir> &&`.
 * Skips dynamic targets (`~`, `$`, backticks) and multi-directory chains where
 * the initial `cd` is not redundant with `cwd`.
 * @param command - raw bash command string.
 * @param cwd - resolved execution directory.
 * @param toolName - registered name.
 * @returns note text, or `undefined` when no reminder applies.
 */
function leadingCdNote(command, cwd, toolName) {
  const target = detectLeadingCd(command)
  if (target === undefined || target.startsWith('~') || /[$`]/.test(target)) return undefined

  let resolvedTarget
  try {
    resolvedTarget = resolveWindowsPath(target, cwd, 'workdir')
  } catch {
    resolvedTarget = undefined
  }

  const norm = p => p.replace(/[\\/]+$/, '').toLowerCase()
  if (resolvedTarget !== undefined && norm(resolvedTarget) === norm(cwd)) {
    return `redundant "cd ${target}" — ${toolName} already runs in ${cwd}; do not prefix future commands with cd.`
  }
  if (/(?:&&|;|\r?\n)\s*cd(?:\s|$)/.test(command)) return undefined
  return `avoid leading "cd ${target}" — ${toolName} starts in ${cwd}; pass workdir instead of prefixing command with cd.`
}

const NODE_FILE_IO_RE = /\b(?:readFile|readFileSync|writeFile|writeFileSync|readdir|readdirSync|globSync|createReadStream|createWriteStream|openSync)\b/
const PYTHON_FILE_IO_RE = /\bopen\s*\(|\.(?:read_text|read_bytes|write_text|write_bytes|glob|rglob|iterdir)\s*\(|\bos\.(?:listdir|walk)\s*\(|\bglob\.glob\s*\(/

/**
 * Extract the pipeline-head segment of each top-level bash statement while
 * ignoring quoted strings, backslash escapes, heredoc bodies, and downstream
 * pipe stages (so `git log | grep fix` is not treated as a `grep` call).
 * @param command - raw bash command string.
 * @returns trimmed pipeline-head segments.
 */
function splitPipelineHeads(command) {
  const heads = []
  let current = ''
  let inPipelineTail = false
  let quote = ''
  let pendingHeredocs = []
  let skippingHeredoc = false

  const flush = () => {
    const trimmed = current.trim()
    if (trimmed !== '') heads.push(trimmed)
    current = ''
    inPipelineTail = false
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]

    if (skippingHeredoc) {
      const nl = command.indexOf('\n', i)
      const end = nl === -1 ? command.length : nl
      const line = command.slice(i, end).replace(/\r$/, '').trim()
      if (line === pendingHeredocs[0]) {
        pendingHeredocs.shift()
        if (pendingHeredocs.length === 0) skippingHeredoc = false
      }
      if (nl === -1) break
      i = nl
      continue
    }

    if (quote === "'") {
      if (ch === "'") quote = ''
      if (!inPipelineTail) current += ch
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        if (!inPipelineTail) current += ch + command[i + 1]
        i++
        continue
      }
      if (ch === '"') quote = ''
      if (!inPipelineTail) current += ch
      continue
    }

    if (ch === '\\' && i + 1 < command.length) {
      if (!inPipelineTail) current += ch + command[i + 1]
      i++
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      if (!inPipelineTail) current += ch
      continue
    }

    if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      const rest = command.slice(i)
      const match = /^<<-?\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([A-Za-z_][A-Za-z0-9_-]*))/.exec(rest)
      if (match !== null) {
        pendingHeredocs.push(match[1] ?? match[2] ?? match[3])
        if (!inPipelineTail) current += match[0]
        i += match[0].length - 1
        continue
      }
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && command[i + 1] === '\n') i++
      flush()
      if (pendingHeredocs.length > 0) skippingHeredoc = true
      continue
    }

    if (ch === ';') {
      flush()
      continue
    }

    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      flush()
      i++
      continue
    }

    if (ch === '|') {
      inPipelineTail = true
      continue
    }

    if (!inPipelineTail) current += ch
  }

  flush()
  return heads
}

/**
 * Strip leading subshell/group braces and `VAR=value` assignments from a
 * pipeline-head segment so `LC_ALL=C cat file` resolves to `cat file`.
 * @param segment - pipeline-head segment.
 * @returns command starting at the executable token.
 */
function stripLeadingAssignments(segment) {
  let text = segment.replace(/^[({\s]+/, '').trimStart()
  while (true) {
    const match = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^']*)'|\S*)\s+/.exec(text)
    if (match === null) break
    text = text.slice(match[0].length).trimStart()
  }
  return text
}

/**
 * Check whether an unquoted substring appears in a pipeline-head segment.
 * @param segment - pipeline-head segment.
 * @param token - literal token to search for outside quotes.
 * @returns true when found unquoted.
 */
function hasUnquotedToken(segment, token) {
  let quote = ''
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") {
      if (ch === "'") quote = ''
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = ''
      continue
    }
    if (ch === '\\') { i++; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (segment.startsWith(token, i)) return true
  }
  return false
}

/**
 * Classify one pipeline-head command when it performs file search, listing,
 * reading, or interpreter file I/O that belongs to the dedicated tools.
 * @param rawSegment - pipeline-head segment.
 * @returns `{ cmd, tool }` when matched, or `undefined`.
 */
function detectShellFileOp(rawSegment) {
  const segment = stripLeadingAssignments(rawSegment)
  if (segment === '') return undefined

  const listMatch = /^(ls|find)(?:\s|$)/.exec(segment)
  if (listMatch !== null) return { cmd: listMatch[1], tool: 'glob' }
  if (/^git(?:\s+(?:-[Cc]\s+\S+|--no-pager))*\s+ls-files(?:\s|$)/.test(segment)) {
    return { cmd: 'git ls-files', tool: 'glob' }
  }

  const grepMatch = /^(grep|egrep|fgrep|rg)(?:\s|$)/.exec(segment)
  if (grepMatch !== null) return { cmd: grepMatch[1], tool: 'grep' }
  if (/^git(?:\s+(?:-[Cc]\s+\S+|--no-pager))*\s+grep(?:\s|$)/.test(segment)) {
    return { cmd: 'git grep', tool: 'grep' }
  }

  if (/^cat(?:\s|$)/.test(segment)) {
    const hasHeredoc = hasUnquotedToken(segment, '<<')
    const hasRedirect = hasUnquotedToken(segment, '>')
    if (hasHeredoc && !hasRedirect) return undefined
    return { cmd: 'cat', tool: hasHeredoc && hasRedirect ? 'write' : 'read' }
  }
  const readMatch = /^(head|tail)(?:\s|$)/.exec(segment)
  if (readMatch !== null) return { cmd: readMatch[1], tool: 'read' }
  if (/^sed(?:\s|$)/.test(segment)) {
    return { cmd: 'sed', tool: /\s-i(?:\S*|\s|$)/.test(segment) ? 'edit' : 'read' }
  }
  if (/^awk(?:\s|$)/.test(segment)) return { cmd: 'awk', tool: 'read' }

  if (/^node(?:\.exe)?\s+(?:.*?\s)?(?:-[ep]|--eval|--print)(?:\s|$)/i.test(segment) && NODE_FILE_IO_RE.test(segment)) {
    return { cmd: 'node -e', tool: 'read/write/glob' }
  }
  if (/^(?:python3?|py)(?:\.exe)?\s+(?:.*?\s)?-c(?:\s|$)/i.test(segment) && PYTHON_FILE_IO_RE.test(segment)) {
    return { cmd: 'python -c', tool: 'read/write/glob' }
  }

  return undefined
}

/**
 * Build a non-blocking soft reminder when a bash command uses shell utilities
 * or inline interpreter I/O for file search, listing, or reading/editing.
 * @param command - raw bash command string.
 * @param toolName - registered name.
 * @returns note text, or `undefined` when no reminder applies.
 */
function shellFileOpNote(command, toolName) {
  const cmds = new Set()
  const tools = new Set()
  for (const segment of splitPipelineHeads(command)) {
    const match = detectShellFileOp(segment)
    if (match === undefined) continue
    cmds.add(match.cmd)
    for (const tool of match.tool.split('/')) tools.add(tool)
  }
  if (cmds.size === 0) return undefined
  const cmdList = [...cmds].map(cmd => `"${cmd}"`).join(', ')
  const toolList = [...tools].join('/')
  const noun = tools.size === 1 ? 'tool' : 'tools'
  return `avoid ${cmdList} in ${toolName} — use the ${toolList} ${noun} instead (issue parallel tool calls for multiple paths or patterns).`
}

/**
 * Reject arguments this tool does not read, naming the accepted ones. Without
 * this check an undeclared key disappears and the call still succeeds, which
 * reads to the model as "the parameter was honoured".
 * @param args - model arguments.
 */
function assertKnownArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new CallArgumentError('arguments must be an object.')
  }
  const unknown = Object.keys(args).filter(key => !KNOWN_ARGUMENTS.includes(key))
  if (unknown.length > 0) {
    const hints = []
    if (unknown.includes('run_in_background')) {
      hints.push('This tool runs in the foreground only and has no background mode.')
    } else if (unknown.includes('sandbox_permissions') || unknown.includes('justification')) {
      hints.push('This tool has no per-call permission arguments; the session policy decides whether it runs.')
    }
    hints.push(`accepted arguments: ${KNOWN_ARGUMENTS.join(', ')}.`)
    const label = unknown.length === 1 ? 'unknown argument' : 'unknown arguments'
    throw new CallArgumentError(`${label}: ${unknown.join(', ')}. ${hints.join(' ')}`)
  }
  if (args.description !== undefined && typeof args.description !== 'string') {
    throw new CallArgumentError('description must be a string.')
  }
  if (args.workdir !== undefined && typeof args.workdir !== 'string') {
    throw new CallArgumentError('workdir must be a string.')
  }
}

/**
 * Read and validate `command` / `script_path`.
 * @param args - model arguments.
 * @returns exactly one source.
 */
function readSource(args) {
  const hasCommand = args.command !== undefined
  const hasScript = args.script_path !== undefined
  if (!hasCommand && !hasScript) {
    throw new CallArgumentError('provide command or script_path.')
  }
  if (hasCommand && hasScript) {
    throw new CallArgumentError('provide exactly one of command and script_path, not both.')
  }

  let command
  if (hasCommand) {
    if (typeof args.command !== 'string') throw new CallArgumentError('command must be a string.')
    if (args.command.trim() === '') throw new CallArgumentError('command must not be empty.')
    if (args.command.length > MAX_COMMAND_LENGTH) {
      throw new CallArgumentError(
        `command is ${args.command.length} characters; Windows rejects command lines over ${MAX_COMMAND_LENGTH}. `
        + 'Write the script to a file and pass it as script_path.',
      )
    }
    command = args.command
  }

  let scriptPath
  if (hasScript) {
    if (typeof args.script_path !== 'string') throw new CallArgumentError('script_path must be a string.')
    const trimmed = args.script_path.trim()
    if (trimmed === '') throw new CallArgumentError('script_path must not be empty.')
    scriptPath = trimmed
  }

  return { command, scriptPath }
}

/**
 * Resolve a script path against the execution directory and require a real file.
 * @param script - model-provided path.
 * @param cwd - execution directory.
 * @returns an absolute Windows path.
 */
function assertScript(script, cwd) {
  const absolute = resolveWindowsPath(script, cwd, 'script_path')
  let stat
  try {
    stat = fs.statSync(absolute, { throwIfNoEntry: false })
  } catch (error) {
    throw new CallArgumentError(`script_path is not accessible: ${absolute} (${errorMessage(error)})`)
  }
  if (stat === undefined) throw new CallArgumentError(`script_path is not an existing file: ${absolute}`)
  if (!stat.isFile()) throw new CallArgumentError(`script_path is not a file: ${absolute}`)
  return absolute
}

/**
 * MSYS bash reads `D:\x\y.sh` as an escape sequence in some positions; forward
 * slashes are unambiguous and accepted by the MSYS runtime.
 * @param file - absolute Windows path.
 * @returns the same path with forward slashes.
 */
function toBashPath(file) {
  return file.replaceAll('\\', '/')
}

/**
 * Refuse to run outside full access (fail-closed). This bundle does not ship a
 * sandbox shim, so running without verified full access would silently bypass
 * the session's confinement.
 * @param ctx - plugin context.
 * @param exec - tool run context.
 */
function refuseUnlessFullAccess(ctx, exec) {
  const service = ctx.get('sandboxPolicy')
  if (typeof service?.resolve !== 'function') {
    throw new UnavailableError(
      `this tool runs only in ${FULL_ACCESS}; the host sandboxPolicy service is unavailable, so full access cannot be verified.`,
    )
  }
  const policy = service.resolve({ session: exec.agent?.session })
  if (policy?.mode === FULL_ACCESS) return
  const mode = typeof policy?.mode === 'string' && policy.mode !== '' ? `"${policy.mode}"` : 'unknown'
  throw new UnavailableError(
    `this tool runs only in ${FULL_ACCESS}; the session sandbox is ${mode}.`,
  )
}

/**
 * Resolve the authoritative session directory.
 * @param ctx - plugin context.
 * @param exec - tool run context.
 * @returns the absolute session workspace, when the host exposes one.
 */
async function sessionDirectory(ctx, exec) {
  const service = ctx.get('workingDirectory')
  if (service === undefined || service === null || exec.agent === undefined) return undefined
  const dir = await service.ensure(exec.agent, exec.signal)
  return typeof dir === 'string' && dir !== '' ? dir : undefined
}

/**
 * Spawn bash and settle it into the canonical result.
 * @param ctx - plugin context.
 * @param argv - executable and arguments.
 * @param cwd - execution directory.
 * @param timeoutMs - kill deadline.
 * @param exec - tool run context.
 * @returns the canonical result value.
 */
async function spawnBash(ctx, argv, cwd, timeoutMs, exec) {
  const timeoutController = new AbortController()
  let timeoutFired = false
  const timer = setTimeout(() => {
    timeoutFired = true
    timeoutController.abort()
  }, timeoutMs)
  timer.unref?.()
  const signal = exec.signal === undefined
    ? timeoutController.signal
    : AbortSignal.any([exec.signal, timeoutController.signal])

  let handle
  try {
    handle = ctx.subprocess.spawn({
      argv,
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
        stderr: { maxBytes: MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
      },
      graceMs: GRACE_MS,
      signal,
      env: SHELL_ENV,
    })
  } catch (error) {
    clearTimeout(timer)
    return failure(refusal('SPAWN_FAILED', `cannot start bash: ${errorMessage(error)}`, {
      retry: 'never',
      nextAction: 'bash could not be started; this is an installation or bashPath problem, not a command problem.',
    }), timeoutMs)
  }

  let outcome
  let engineError
  try {
    outcome = await handle.done
  } catch (error) {
    engineError = errorMessage(error)
  } finally {
    clearTimeout(timer)
  }

  const exitCode = typeof outcome?.exitCode === 'number' ? outcome.exitCode : null
  const exitSignal = typeof outcome?.signal === 'string' && outcome.signal !== '' ? outcome.signal : null
  const cancelledByCaller = exec.signal?.aborted === true
  const timedOut = timeoutFired && !cancelledByCaller

  const stdoutRead = readStream(handle.collected?.stdout, 'stdout')
  const stderrRead = readStream(handle.collected?.stderr, 'stderr')
  const errorParts = [engineError, stdoutRead.error, stderrRead.error].filter(Boolean)
  const combinedError = errorParts.join('; ')

  let failurePayload
  if (cancelledByCaller && (exitCode !== 0 || exitSignal !== null || combinedError !== '')) {
    const detail = combinedError !== '' ? ` (${combinedError})` : ''
    failurePayload = refusal('CANCELLED', `the call was cancelled while running.${detail}`, {
      effectState: 'unknown',
      retry: 'never',
    })
  } else if (combinedError !== '') {
    failurePayload = refusal('SUBPROCESS_ERROR', combinedError, { effectState: 'unknown', retry: 'never' })
  }

  return withStatus({
    exitCode,
    signal: exitSignal,
    timedOut,
    timeoutMs,
    stdout: stdoutRead.stream,
    stderr: stderrRead.stream,
    ...(failurePayload === undefined ? {} : { failure: failurePayload }),
  })
}

/**
 * Read one collected stream, surfacing read exceptions instead of pretending
 * the output was empty.
 * @param reader - collected output reader.
 * @param label - stream name (`stdout` or `stderr`).
 * @returns `{ stream, error? }`.
 */
function readStream(reader, label) {
  let value
  try {
    value = reader?.readFrom?.(0)
  } catch (error) {
    return {
      stream: { text: '', truncated: false },
      error: `${label} read failed: ${errorMessage(error)}`,
    }
  }
  if (value === undefined || value === null) return { stream: { text: '', truncated: false } }
  return {
    stream: {
      text: typeof value.text === 'string' ? value.text : '',
      truncated: value.lossy === true,
      ...(typeof value.spillPath === 'string' ? { spillPath: value.spillPath } : {}),
    },
  }
}

/**
 * Describe a failure: `effectState` says whether the command could have run, and
 * `retry` says whether repeating the call could help.
 * @param code - failure class understood by the model and the UI.
 * @param message - model-facing reason.
 * @param options - overrides for `effectState` (default `none`), `retry`
 *   (default `after-input-change`) and `nextAction`.
 * @returns the failure payload.
 */
function refusal(code, message, options = {}) {
  return {
    code,
    message,
    effectState: options.effectState ?? 'none',
    retry: options.retry ?? 'after-input-change',
    ...(options.nextAction === undefined ? {} : { nextAction: options.nextAction }),
  }
}

/**
 * Build a result that carries no command result at all. Failure is data: the model
 * sees the reason and can switch shells or fix its arguments without a thrown tool
 * error, and the value still satisfies `output.schema`.
 * @param payload - failure payload.
 * @param timeoutMs - budget that applied.
 * @returns a canonical failed value.
 */
function failure(payload, timeoutMs) {
  return withStatus({
    exitCode: null,
    signal: null,
    timedOut: false,
    timeoutMs,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
    failure: payload,
  })
}

/**
 * Derive `status`. Only a clean exit is completed: a timeout, a signal or an engine
 * failure makes the call failed even when the process exited with 0.
 * @param value - result value without `status`.
 * @returns the same value with `status` first.
 */
function withStatus(value) {
  const completed = value.exitCode === 0
    && value.timedOut !== true
    && value.signal === null
    && value.failure === undefined
  return { status: completed ? 'completed' : 'failed', ...value }
}

/**
 * Render one result for the model.
 * @param value - canonical result.
 * @returns model-facing text.
 */
export function renderResult(value) {
  if (value === null || typeof value !== 'object') return '(no result)'
  const parts = []
  const stdout = typeof value.stdout?.text === 'string' ? value.stdout.text : ''
  const stderr = typeof value.stderr?.text === 'string' ? value.stderr.text : ''
  const failure = value.failure !== null && typeof value.failure === 'object' ? value.failure : undefined
  if (stdout.trimEnd() !== '') parts.push(stdout.trimEnd())
  if (stderr.trim() !== '') parts.push(`[stderr]\n${stderr.trimEnd()}`)
  if (parts.length === 0 && failure === undefined) parts.push('(no output)')
  for (const stream of ['stdout', 'stderr']) {
    const entry = value[stream]
    if (entry?.truncated === true) {
      parts.push(`[${stream} truncated; full output: ${typeof entry.spillPath === 'string' ? entry.spillPath : 'unavailable'}]`)
    }
  }
  if (failure !== undefined) {
    const nextAction = typeof failure.nextAction === 'string' && failure.nextAction !== '' ? ` ${failure.nextAction}` : ''
    parts.push(`[${failure.code}; effects: ${failure.effectState}; retry: ${failure.retry}] ${failure.message}${nextAction}`)
  }
  if (value.timedOut === true) parts.push(`[timed out after ${value.timeoutMs}ms; the whole process tree was stopped]`)
  if (typeof value.signal === 'string' && value.signal !== '') parts.push(`[killed by signal: ${value.signal}]`)
  if (typeof value.exitCode === 'number') parts.push(`[exit code: ${value.exitCode}]`)
  if (typeof value.note === 'string' && value.note !== '') parts.push(`[note: ${value.note}]`)
  return parts.join('\n')
}

/**
 * Title for the terminal card: the command's first line, or the script being run.
 * @param args - model arguments.
 * @returns a single-line title, empty when the call has no source.
 */
function callTitle(args) {
  const command = typeof args?.command === 'string' ? args.command.trim() : ''
  const script = typeof args?.script_path === 'string' ? args.script_path.trim() : ''
  const raw = command !== '' ? command : script !== '' ? `bash ${script}` : ''
  if (raw === '') return ''
  const lines = raw.split(/\r?\n/)
  const firstLine = lines[0].trim()
  const hasMore = lines.slice(1).some(line => line.trim() !== '')
  const titled = hasMore ? `${firstLine} ...` : firstLine
  return titled.length > 160 ? `${titled.slice(0, 157)}...` : titled
}

/**
 * Render the pending call as a terminal card. Presentation is derived from the
 * arguments alone, so the host can replay it without an execution.
 * @param args - model arguments.
 * @returns a terminal call view, or undefined when there is nothing to show.
 */
function presentCall(args) {
  const title = callTitle(args)
  if (title === '') return undefined
  const view = { card: 'terminal', title }
  const description = typeof args?.description === 'string' ? args.description.trim() : ''
  if (description !== '') view.description = description
  const workdir = typeof args?.workdir === 'string' ? args.workdir.trim() : ''
  if (workdir !== '') view.cwd = workdir
  return view
}

/**
 * Project the exit status onto the result meta, which is what `presentResult` can
 * read back: the rendered content is the model-facing text, not the status.
 * @param _args - model arguments.
 * @param value - canonical result.
 * @returns the persisted presentation payload.
 */
function presentationMeta(_args, value) {
  const exitCode = typeof value?.exitCode === 'number' ? value.exitCode : null
  const signal = typeof value?.signal === 'string' && value.signal !== '' ? value.signal : null
  if (value?.timedOut === true && exitCode === 0) {
    return { terminal: { exitCode: null, signal: signal ?? 'TIMEOUT' } }
  }
  return { terminal: { exitCode, signal } }
}

/**
 * Render the completed call as a terminal card with its output and exit pill.
 * @param _args - model arguments.
 * @param result - host tool result.
 * @returns a terminal result view.
 */
function presentResult(_args, result) {
  const output = Array.isArray(result?.content)
    ? result.content
      .map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .filter(text => text !== '')
      .join('\n')
    : ''
  const view = { card: 'terminal' }
  if (output !== '') view.output = output
  const exitCode = result?.meta?.terminal?.exitCode
  const signal = result?.meta?.terminal?.signal
  if (typeof exitCode === 'number') view.exitCode = exitCode
  else if (typeof signal === 'string' && signal !== '') view.signal = signal
  return view
}

/**
 * Build the prompt guidance for this tool.
 * @param toolName - registered tool name.
 * @param settings - normalized settings.
 * @returns prompt section text.
 */
function guidance(toolName, settings) {
  const lines = [
    `### \`${toolName}\` on Windows`,
    '',
    `\`${toolName}\` runs GNU bash (Git Bash / MSYS2) over the Windows filesystem, in \`danger-full-access\` sessions only.`,
    `- NEVER use \`${toolName}\` to list directories, search files/content, or read/edit/write files — use \`glob\`, \`grep\`, \`read\`, \`edit\`, and \`write\` instead. To inspect multiple paths or patterns, issue parallel \`glob\`/\`grep\`/\`read\` calls rather than chaining \`ls\`/\`find\`/\`grep\`/\`rg\`/\`git grep\`/\`git ls-files\`/\`cat\`/\`sed\`/\`awk\` or running \`node -e\`/\`python -c\` (\`fs.readFile\`, \`open()\`, etc.).`,
    `- Only use \`${toolName}\` for tasks without a dedicated tool: builds, tests, git operations, package managers, make, and running project scripts.`,
    '- MSYS paths: native Windows programs (`node`, `python`, `cmd`, etc.) do not understand `/d/repo`; pass relative paths or `D:/repo`, and quote paths with spaces. Prefix `MSYS_NO_PATHCONV=1` when passing slash-prefixed arguments to native binaries (`cmd /c`, `openssl -subj /CN=...`, `docker -v`).',
  ]
  if (settings.extraGuidance !== '') lines.push('', settings.extraGuidance)
  return lines.join('\n')
}

/**
 * Prompt section published when bash cannot be resolved, so the model learns it has
 * no bash instead of assuming one exists.
 * @param error - why resolution failed.
 * @returns prompt section text.
 */
function unavailable(error) {
  return [
    `### ${TOOL_NAME} is unavailable on this host`,
    '',
    `Git Bash is unavailable, so this bundle did not register \`${TOOL_NAME}\`: ${error}`,
    'Use `pwsh` for shell work, and do not describe bash commands as having run.',
  ].join('\n')
}

/**
 * Test one path for being an existing regular file.
 * @param file - candidate path.
 * @returns whether the file exists.
 */
function isFile(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

/**
 * Deduplicate Windows paths case-insensitively, preserving order.
 * @param values - candidate paths.
 * @returns unique paths.
 */
function dedupe(values) {
  const seen = new Set()
  return values.filter(value => {
    const key = value.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Read a human-readable message from an unknown thrown value.
 * @param error - thrown value.
 * @returns message text.
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
