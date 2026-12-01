import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import {
  Config,
  apply,
  createDefinition,
  isWslBashLauncher,
  pathCandidates,
  renderResult,
  resolveBash,
  resolveWorkdir,
  wellKnownCandidates,
} from '../index.js'

const SIGNAL = new AbortController().signal
const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe'
const SETTINGS = { bashPath: undefined, timeoutMs: 120_000, extraGuidance: '' }

/**
 * Build the smallest context the tool body touches.
 * @param policy - sandbox mode the session reports.
 * @param onSpawn - called for every spawn attempt.
 * @returns a stub plugin context.
 */
function stubContext(policy, onSpawn = () => { throw new Error('spawn must not run here') }) {
  return {
    subprocess: { spawn: onSpawn },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: policy }) }
      if (name === 'workingDirectory') return { ensure: async () => 'C:\\ws' }
      return undefined
    },
  }
}

/**
 * Build a subprocess handle around one settled outcome.
 * @param outcome - value `done` resolves to, or an error it rejects with.
 * @param streams - collected stream texts.
 * @returns a spawn result.
 */
function handleFor(outcome, streams = { stdout: 'ok\n', stderr: '' }) {
  const reader = text => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  return {
    done: outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome),
    collected: { stdout: reader(streams.stdout), stderr: reader(streams.stderr) },
  }
}

/**
 * Run one call with directory checks stubbed out, so the post-spawn path can be
 * exercised on a host that has no Windows drive.
 * @param spawn - spawn implementation.
 * @param args - model arguments.
 * @returns the canonical result value.
 */
async function executeWithoutWindows(spawn, args) {
  const realStat = fs.statSync
  fs.statSync = () => ({ isDirectory: () => true, isFile: () => true })
  try {
    const tool = createDefinition(stubContext('danger-full-access', spawn), BASH, SETTINGS)
    return await tool.execute(args, { signal: SIGNAL, agent: {} })
  } finally {
    fs.statSync = realStat
  }
}

test('resolveWorkdir maps MSYS and drive paths', () => {
  assert.equal(resolveWorkdir('D:/repo', 'C:\\ws'), 'D:\\repo')
  assert.equal(resolveWorkdir('/d/repo', 'C:\\ws'), 'D:\\repo')
  assert.equal(resolveWorkdir('/cygdrive/d/repo', 'C:\\ws'), 'D:\\repo')
  assert.equal(resolveWorkdir('sub/dir', 'C:\\ws'), 'C:\\ws\\sub\\dir')
  assert.equal(resolveWorkdir(undefined, 'C:\\ws'), 'C:\\ws')
  assert.equal(resolveWorkdir('\\\\server\\share', 'C:\\ws'), '\\\\server\\share\\')
})

test('resolveWorkdir rejects ambiguous directories', () => {
  assert.throws(() => resolveWorkdir('/tmp', 'C:\\ws'), /drive-less path/)
  assert.throws(() => resolveWorkdir('D:child', 'C:\\ws'), /drive-relative/)
  assert.throws(() => resolveWorkdir('sub', undefined), /no workspace directory/)
})

test('isWslBashLauncher rejects the WSL entry points only', () => {
  const env = { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\b\\AppData\\Local' }
  assert.equal(isWslBashLauncher('C:\\Windows\\System32\\bash.exe', env, 'win32'), true)
  assert.equal(isWslBashLauncher('c:/windows/system32/bash.exe', env, 'win32'), true)
  assert.equal(isWslBashLauncher('C:\\Users\\b\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe', env, 'win32'), true)
  assert.equal(isWslBashLauncher(BASH, env, 'win32'), false)
})

test('an explicit bashPath never falls back to another installation', () => {
  const result = resolveBash({ bashPath: 'C:\\missing\\bash.exe' }, {}, 'win32')
  assert.match(result.error, /not an existing file/)
})

test('renderResult keeps stderr, truncation, timeout and exit status distinct', () => {
  const text = renderResult({
    status: 'failed',
    exitCode: 3,
    signal: 'SIGTERM',
    timedOut: true,
    timeoutMs: 1_000,
    stdout: { text: 'hi\n', truncated: false },
    stderr: { text: 'warn\n', truncated: true, spillPath: 'C:\\tmp\\spill' },
    failure: { code: 'SUBPROCESS_ERROR', message: 'boom', effectState: 'unknown', retry: 'never' },
  })
  assert.match(text, /^hi\n\[stderr\]\nwarn/)
  assert.match(text, /\[stderr truncated; full output: C:\\tmp\\spill\]/)
  assert.match(text, /\[SUBPROCESS_ERROR; effects: unknown; retry: never\] boom/)
  assert.match(text, /\[timed out after 1000ms/)
  assert.match(text, /\[killed by signal: SIGTERM\]/)
  assert.match(text, /\[exit code: 3\]/)
  assert.equal(renderResult({ status: 'completed', exitCode: 0, signal: null, timedOut: false, timeoutMs: 1, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } }), '(no output)\n[exit code: 0]')
})

test('a refusal renders its code, effects and retry without inventing output', () => {
  const text = renderResult({
    status: 'failed',
    exitCode: null,
    signal: null,
    timedOut: false,
    timeoutMs: 120_000,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
    failure: {
      code: 'INVALID_ARGUMENT',
      message: 'provide command or script_path.',
      effectState: 'none',
      retry: 'after-input-change',
      nextAction: 'accepted arguments: command, script_path.',
    },
  })
  assert.equal(text, '[INVALID_ARGUMENT; effects: none; retry: after-input-change] provide command or script_path. accepted arguments: command, script_path.')
})

test('a restricted session is refused before anything spawns', async () => {
  const tool = createDefinition(stubContext('workspace-write'), BASH, SETTINGS)
  const result = await tool.execute({ command: 'echo hi' }, { signal: SIGNAL, agent: {} })
  assert.equal(result.status, 'failed')
  assert.equal(result.failure.code, 'EXECUTOR_UNAVAILABLE')
  assert.equal(result.failure.effectState, 'none')
  assert.equal(result.failure.retry, 'never')
  assert.match(result.failure.message, /runs only in danger-full-access/)
  assert.match(result.failure.message, /workspace-write/)
})

test('unknown arguments are rejected instead of silently dropped', async () => {
  const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)
  const background = await tool.execute(
    { command: 'npm run dev', run_in_background: true },
    { signal: SIGNAL, agent: {} },
  )
  assert.equal(background.status, 'failed')
  assert.equal(background.failure.code, 'INVALID_ARGUMENT')
  assert.equal(background.failure.effectState, 'none')
  assert.equal(background.failure.retry, 'after-input-change')
  assert.match(background.failure.message, /unknown argument: run_in_background/)
  assert.match(background.failure.message, /foreground only/)

  const permission = await tool.execute(
    { command: 'rm -rf build', sandbox_permissions: 'danger-full-access', justification: 'clean' },
    { signal: SIGNAL, agent: {} },
  )
  assert.match(permission.failure.message, /unknown arguments: sandbox_permissions, justification/)
  assert.match(permission.failure.message, /no per-call permission arguments/)

  const other = await tool.execute({ command: 'ls', depth: 2 }, { signal: SIGNAL, agent: {} })
  assert.match(other.failure.message, /accepted arguments: description, command, script_path, workdir, timeoutMs/)
})

test('source validation runs before execution', async () => {
  const tool = createDefinition(stubContext('workspace-write'), BASH, SETTINGS)
  const cases = [
    [{}, /provide command or script_path/],
    [{ command: '', script_path: 'x.sh' }, /exactly one/],
    [{ command: 'echo hi', script_path: 'x.sh' }, /exactly one/],
    [{ command: '   ' }, /must not be empty/],
    [{ command: 'x'.repeat(30_001) }, /script_path/],
    [{ command: 'echo hi', timeoutMs: -1 }, /timeoutMs must be a positive number/],
  ]
  for (const [args, expected] of cases) {
    const result = await tool.execute(args, { signal: SIGNAL, agent: {} })
    assert.equal(result.status, 'failed')
    assert.match(result.failure.message, expected)
  }
})

test('a full-access call with a missing workdir fails clearly and never spawns', async () => {
  const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)
  const result = await tool.execute({ command: 'ls', workdir: 'C:\\definitely-missing-9d3f' }, { signal: SIGNAL, agent: {} })
  assert.equal(result.status, 'failed')
  assert.equal(result.failure.code, 'INVALID_ARGUMENT')
  assert.match(result.failure.message, /workdir does not exist/)
})

test('a cancelled call reports CANCELLED and never spawns', async () => {
  const controller = new AbortController()
  controller.abort()
  const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)
  const result = await tool.execute({ command: 'ls' }, { signal: controller.signal, agent: {} })
  assert.equal(result.failure.code, 'CANCELLED')
  assert.equal(result.failure.retry, 'never')
})

test('a clean exit is completed', async () => {
  const result = await executeWithoutWindows(
    () => handleFor({ exitCode: 0, signal: null }),
    { command: 'echo ok' },
  )
  assert.equal(result.status, 'completed')
  assert.equal(result.exitCode, 0)
  assert.equal(result.failure, undefined)
  assert.equal(renderResult(result), 'ok\n[exit code: 0]')
})

test('a non-zero exit is failed but not a failure payload', async () => {
  const result = await executeWithoutWindows(
    () => handleFor({ exitCode: 2, signal: null }),
    { command: 'exit 2', workdir: 'D:/repo' },
  )
  assert.equal(result.status, 'failed')
  assert.equal(result.exitCode, 2)
  assert.equal(result.failure, undefined)
  assert.equal(renderResult(result), 'ok\n[exit code: 2]')
})

test('a broken output stream keeps the run and marks effects unknown', async () => {
  const result = await executeWithoutWindows(
    () => handleFor(new Error('stream broke')),
    { command: 'make' },
  )
  assert.equal(result.status, 'failed')
  assert.equal(result.failure.code, 'SUBPROCESS_ERROR')
  assert.equal(result.failure.effectState, 'unknown')
  assert.equal(result.failure.retry, 'never')
  assert.match(renderResult(result), /\[SUBPROCESS_ERROR; effects: unknown; retry: never\] stream broke/)
})

test('the terminal card carries the command, its description and the exit status', () => {
  const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)

  assert.deepEqual(tool.presentCall({ command: 'git status', description: 'Show repo status', workdir: 'D:/repo' }), {
    card: 'terminal',
    title: 'git status',
    description: 'Show repo status',
    cwd: 'D:/repo',
  })
  assert.equal(tool.presentCall({ command: 'echo a\necho b' }).title, 'echo a ...')
  assert.equal(tool.presentCall({ script_path: 'C:\\repo\\build.sh', workdir: 'C:\\repo' }).title, 'bash C:\\repo\\build.sh')
  assert.equal(tool.presentCall({ workdir: 'D:/repo' }), undefined)

  const value = { status: 'failed', exitCode: 2, signal: null, timedOut: false, timeoutMs: 120_000, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } }
  const meta = tool.output.presentationMeta({}, value)
  assert.deepEqual(meta, { terminal: { exitCode: 2, signal: null } })
  assert.deepEqual(
    tool.presentResult({}, { content: [{ type: 'text', text: 'ok\n[exit code: 2]' }], isError: false, meta }),
    { card: 'terminal', output: 'ok\n[exit code: 2]', exitCode: 2 },
  )
  assert.deepEqual(
    tool.presentResult({}, { content: [], isError: true, meta: { terminal: { exitCode: null, signal: 'SIGKILL' } } }),
    { card: 'terminal', signal: 'SIGKILL' },
  )
})

test('the definition exposes one model-facing text block', () => {
  const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)
  assert.equal(tool.name, 'win_bash')
  assert.equal(tool.description.includes('grep/sed/awk/find'), false)
  // dsh-default-overrides' discourageShellFileOps keys on this phrase to avoid a second, broader ban.
  assert.match(tool.description, /NEVER use this tool for file search/)
  assert.match(tool.description, /node -e\/python -c file I\/O/)
  assert.doesNotMatch(tool.description, /Fine: grep/)
  assert.match(tool.description, /parallel glob\/grep\/read/)
  assert.match(tool.description, /make > build\.log 2>&1/)
  assert.match(tool.description, /grep\/rg\/`git grep` on any file or directory/)
  assert.match(tool.description, /file listings piped into grep/)
  assert.doesNotMatch(tool.description, /grep -r/)
  assert.match(tool.description, /NEVER `cd D:\/repo && git status`/)
  assert.match(tool.description, /npm test \| tail/)
  assert.match(tool.description, /process tree is killed/)
  assert.match(tool.parameters.properties.command.description, /NEVER start with `cd <dir> &&`/)
  assert.doesNotMatch(tool.parameters.properties.workdir.description, /cd /)
  assert.match(tool.parameters.properties.script_path.description, /outside the repo, e\.g\. \S+\/dsh-run\.sh/)
  assert.match(tool.parameters.properties.timeoutMs.description, /Raise it for long builds/)
  const blocks = tool.output.render({}, {
    status: 'completed',
    exitCode: 0,
    signal: null,
    timedOut: false,
    timeoutMs: 120_000,
    stdout: { text: 'ok\n', truncated: false },
    stderr: { text: '', truncated: false },
  })
  assert.deepEqual(blocks, [{ type: 'text', text: 'ok\n[exit code: 0]' }])
})

/**
 * Build a plugin context that records what `apply` registers and publishes.
 * @returns the context and the recorded effects.
 */
function recordingContext() {
  const seen = { registrations: [], sections: [] }
  return {
    seen,
    ctx: {
      logger: { info() {}, warn() {} },
      get: () => undefined,
      effect(factory) {
        factory()
      },
      tools: {
        register(definition) {
          seen.registrations.push(definition)
          return () => {}
        },
      },
      systemPrompt: {
        getSectionOrder: name => (name === 'TOOL_BASH' ? 1000 : undefined),
        section(section) {
          seen.sections.push(section)
          return () => {}
        },
      },
    },
  }
}

/**
 * Run a callback with `process.platform` reporting Windows and every path check
 * stubbed, so `apply` can be exercised off a Windows box.
 * @param fn - callback to run.
 * @param fileExists - whether stubbed path checks report a regular file.
 * @returns whatever the callback returns.
 */
async function onFakeWindows(fn, fileExists) {
  const realStat = fs.statSync
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  fs.statSync = () => (fileExists ? { isDirectory: () => true, isFile: () => true } : undefined)
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    return await fn()
  } finally {
    fs.statSync = realStat
    Object.defineProperty(process, 'platform', platformDescriptor)
  }
}

test('apply registers the tool and publishes the guidance section', async () => {
  const { ctx, seen } = recordingContext()
  await onFakeWindows(() => apply(ctx, { bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe' }), true)

  assert.equal(seen.registrations.length, 1)
  assert.equal(seen.registrations[0].name, 'win_bash')
  assert.equal(typeof seen.registrations[0].presentCall, 'function')
  assert.equal(typeof seen.registrations[0].output.presentationMeta, 'function')
  assert.equal(seen.sections.length, 1)
  assert.equal(seen.sections[0].name, 'dsh-win-bash:guidance')
  assert.equal(seen.sections[0].order, 1000)
  assert.equal(seen.sections[0].interpolate, false)
  assert.equal(seen.sections[0].text.includes('grep/sed/awk/find'), false)
  assert.match(seen.sections[0].text, /^### `win_bash` on Windows/)
  assert.match(seen.sections[0].text, /`win_bash` runs GNU bash .* in `danger-full-access` sessions only\./)
  assert.doesNotMatch(seen.sections[0].text, /\bpwsh\b/)
  assert.match(seen.sections[0].text, /NEVER use `win_bash` to list directories, search files\/content, or read\/edit\/write files/)
  assert.match(seen.sections[0].text, /parallel `glob`\/`grep`\/`read`/)
  assert.match(seen.sections[0].text, /fs\.readFile/)
  assert.match(seen.sections[0].text, /Only use `win_bash` for tasks without a dedicated tool/)
  // Tool-local rules live in the description only; the section must not repeat them.
  assert.doesNotMatch(seen.sections[0].text, /cd <dir>|head|spillPath|script_path|Foreground/)
})

test('an unusable bashPath publishes why bash is missing instead of staying silent', async () => {
  const { ctx, seen } = recordingContext()
  await onFakeWindows(() => apply(ctx, { bashPath: 'C:\\missing\\bash.exe' }), false)

  assert.equal(seen.registrations.length, 0)
  assert.equal(seen.sections.length, 1)
  assert.equal(seen.sections[0].name, 'dsh-win-bash:unavailable')
  assert.match(seen.sections[0].text, /not an existing file/)
  assert.match(seen.sections[0].text, /pwsh/)
})

test('the bundle patch imports the package by its published name', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const declared = patch.match(/^\s*name:\s*"?([^"\s]+)"?\s*$/m)

  assert.ok(declared, 'cordis.patch.yml must declare the entry name')
  assert.equal(declared[1], pkg.name)
})

test('a taken win_bash name falls back to bash and the guidance follows it', async () => {
  const seen = { registrations: [], sections: [] }
  const ctx = {
    logger: { info() {}, warn() {} },
    get: () => undefined,
    effect(factory) { factory() },
    tools: {
      register(definition) {
        if (definition.name === 'win_bash') throw new Error('tool "win_bash" is already registered')
        seen.registrations.push(definition)
        return () => {}
      },
    },
    systemPrompt: {
      getSectionOrder: () => 1000,
      section(section) {
        seen.sections.push(section)
        return () => {}
      },
    },
  }

  await onFakeWindows(() => apply(ctx, { bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe' }), true)

  assert.equal(seen.registrations.length, 1)
  assert.equal(seen.registrations[0].name, 'bash')
  assert.match(seen.sections[0].text, /^### `bash` on Windows/)
  assert.doesNotMatch(seen.sections[0].text, /\bpwsh\b/)
  assert.match(seen.sections[0].text, /`bash` runs GNU bash/)
  assert.match(seen.sections[0].text, /NEVER use `bash` to list directories/)

  const tool = seen.registrations[0]
  const realStat = fs.statSync
  fs.statSync = () => ({ isDirectory: () => true, isFile: () => true })
  try {
    const def = createDefinition(stubContext('danger-full-access', () => handleFor({ exitCode: 0, signal: null })), BASH, SETTINGS, tool.name)
    const cdResult = await def.execute({ command: 'cd C:/ws && git status' }, { signal: SIGNAL, agent: {} })
    assert.match(cdResult.note, /— bash already runs in C:\\ws/)
    const fileOpResult = await def.execute({ command: 'grep foo a.js' }, { signal: SIGNAL, agent: {} })
    assert.match(fileOpResult.note, /^avoid "grep" in bash — use the grep tool instead/)
  } finally {
    fs.statSync = realStat
  }
})

test('the config schema accepts the documented shape and names typos', () => {
  const validate = Config['~standard'].validate

  assert.equal(validate({}).value.timeoutMs, undefined)
  assert.equal(validate({ timeoutMs: 120_000, bashPath: 'C:\\Git\\bin\\bash.exe' }).value.timeoutMs, 120_000)
  assert.match(validate({ bashpath: 'C:\\Git\\bin\\bash.exe' }).issues[0].message, /unknown config key "bashpath"/)
  assert.match(validate({ timeoutMs: '120000' }).issues[0].message, /must be a finite number/)
  assert.match(validate({ extraGuidance: 5 }).issues[0].message, /must be a string/)
  assert.match(validate('nope').issues[0].message, /config must be an object/)
})


test('resolveWorkdir handles MSYS drive roots and rejects non-string inputs', () => {
  assert.equal(resolveWorkdir('/d', 'C:\\ws'), 'D:\\')
  assert.equal(resolveWorkdir('/cygdrive/d', 'C:\\ws'), 'D:\\')
  assert.throws(() => resolveWorkdir(123, 'C:\\ws'), /workdir must be a string/)
  assert.throws(() => resolveWorkdir(null, 'C:\\ws'), /workdir must be a string/)
})

test('script_path resolves relative and MSYS paths, passes --, and validates paths safely', async () => {
  const seenArgv = []
  const okRelative = await executeWithoutWindows(
    options => {
      seenArgv.push(options.argv)
      return handleFor({ exitCode: 0, signal: null })
    },
    { script_path: 'scripts/run.sh' },
  )
  assert.equal(okRelative.status, 'completed')
  assert.deepEqual(seenArgv[0], [BASH, '--', 'C:/ws/scripts/run.sh'])

  const okMsys = await executeWithoutWindows(
    options => {
      seenArgv.push(options.argv)
      return handleFor({ exitCode: 0, signal: null })
    },
    { script_path: '/d/repo/run.sh' },
  )
  assert.equal(okMsys.status, 'completed')
  assert.deepEqual(seenArgv[1], [BASH, '--', 'D:/repo/run.sh'])

  const realStat = fs.statSync
  fs.statSync = target => {
    if (String(target).includes('locked.sh')) {
      const err = new Error('permission denied')
      err.code = 'EACCES'
      throw err
    }
    return { isDirectory: () => true, isFile: () => true }
  }
  try {
    const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)
    const driveless = await tool.execute({ script_path: '/tmp/run.sh' }, { signal: SIGNAL, agent: {} })
    assert.equal(driveless.status, 'failed')
    assert.equal(driveless.failure.code, 'INVALID_ARGUMENT')
    assert.match(driveless.failure.message, /drive-less path/)

    const driveRelative = await tool.execute({ script_path: 'D:run.sh' }, { signal: SIGNAL, agent: {} })
    assert.equal(driveRelative.status, 'failed')
    assert.equal(driveRelative.failure.code, 'INVALID_ARGUMENT')
    assert.match(driveRelative.failure.message, /drive-relative/)

    const denied = await tool.execute({ script_path: 'locked.sh' }, { signal: SIGNAL, agent: {} })
    assert.equal(denied.status, 'failed')
    assert.equal(denied.failure.code, 'INVALID_ARGUMENT')
    assert.equal(denied.failure.effectState, 'none')
    assert.match(denied.failure.message, /script_path is not accessible.*permission denied/)
  } finally {
    fs.statSync = realStat
  }
})

test('strict argument types, fractional timeoutMs, and mixed unknown arguments are rejected', async () => {
  const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)
  const cases = [
    [{ command: 'echo hi', timeoutMs: 0.5 }, /timeoutMs must be a positive number/],
    [{ command: 'echo hi', timeoutMs: '1000' }, /timeoutMs must be a positive number/],
    [{ command: 'echo hi', workdir: 123 }, /workdir must be a string/],
    [{ command: 'echo hi', description: 42 }, /description must be a string/],
    [{ command: 123 }, /command must be a string/],
    [{ script_path: 123 }, /script_path must be a string/],
    [{ script_path: '   ' }, /script_path must not be empty/],
    [{ command: 'echo hi', script_path: '' }, /exactly one/],
    [{ command: 'echo hi', script_path: 123 }, /exactly one/],
  ]
  for (const [args, expected] of cases) {
    const result = await tool.execute(args, { signal: SIGNAL, agent: {} })
    assert.equal(result.status, 'failed')
    assert.equal(result.failure.code, 'INVALID_ARGUMENT')
    assert.match(result.failure.message, expected)
  }

  const mixedUnknown = await tool.execute(
    { command: 'npm run dev', run_in_background: true, extra: 1 },
    { signal: SIGNAL, agent: {} },
  )
  assert.match(mixedUnknown.failure.message, /foreground only/)
  assert.match(mixedUnknown.failure.message, /accepted arguments: description, command, script_path, workdir, timeoutMs/)
})

test('sandboxPolicy is fail-closed when missing or returning undefined', async () => {
  const noServiceCtx = {
    subprocess: { spawn() { throw new Error('spawn must not run here') } },
    get: name => (name === 'workingDirectory' ? { ensure: async () => 'C:\\ws' } : undefined),
  }
  const missingTool = createDefinition(noServiceCtx, BASH, SETTINGS)
  const missingResult = await missingTool.execute({ command: 'echo hi' }, { signal: SIGNAL, agent: {} })
  assert.equal(missingResult.status, 'failed')
  assert.equal(missingResult.failure.code, 'EXECUTOR_UNAVAILABLE')
  assert.equal(missingResult.failure.effectState, 'none')
  assert.equal(missingResult.failure.retry, 'never')
  assert.match(missingResult.failure.message, /sandboxPolicy service is unavailable/)

  const unknownModeTool = createDefinition(stubContext(undefined), BASH, SETTINGS)
  const unknownResult = await unknownModeTool.execute({ command: 'echo hi' }, { signal: SIGNAL, agent: {} })
  assert.equal(unknownResult.status, 'failed')
  assert.equal(unknownResult.failure.code, 'EXECUTOR_UNAVAILABLE')
  assert.match(unknownResult.failure.message, /session sandbox is unknown/)
})

test('spawnBash handles timeout with exitCode 0, mid-flight cancel, readStream errors, and SHELL_ENV', async () => {
  let capturedEnv
  const timeoutResult = await executeWithoutWindows(
    options => {
      capturedEnv = options.env
      return {
        done: new Promise(resolve => {
          options.signal.addEventListener('abort', () => resolve({ exitCode: 0, signal: null }), { once: true })
        }),
        collected: {
          stdout: { readFrom: () => ({ text: 'partial\n', lossy: false }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
      }
    },
    { command: 'sleep 1', timeoutMs: 15 },
  )
  assert.equal(capturedEnv.GIT_TERMINAL_PROMPT, '0')
  assert.equal(capturedEnv.LC_ALL, 'C.UTF-8')
  assert.equal(timeoutResult.status, 'failed')
  assert.equal(timeoutResult.timedOut, true)
  assert.equal(timeoutResult.exitCode, 0)
  const tool = createDefinition(stubContext('danger-full-access'), BASH, SETTINGS)
  const meta = tool.output.presentationMeta({}, timeoutResult)
  assert.deepEqual(meta, { terminal: { exitCode: null, signal: 'TIMEOUT' } })
  assert.deepEqual(
    tool.presentResult({}, { content: [{ type: 'text', text: renderResult(timeoutResult) }], isError: false, meta }),
    { card: 'terminal', output: 'partial\n[timed out after 15ms; the whole process tree was stopped]\n[exit code: 0]', signal: 'TIMEOUT' },
  )

  for (const settle of [() => ({ exitCode: 1, signal: null }), () => Promise.reject(new Error('aborted'))]) {
    const controller = new AbortController()
    const realStat = fs.statSync
    fs.statSync = () => ({ isDirectory: () => true, isFile: () => true })
    try {
      const cancelTool = createDefinition(
        stubContext('danger-full-access', options => ({
          done: new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => {
              Promise.resolve().then(settle).then(resolve, reject)
            }, { once: true })
            queueMicrotask(() => controller.abort())
          }),
          collected: {
            stdout: { readFrom: () => ({ text: 'so far\n', lossy: false }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
        })),
        BASH,
        SETTINGS,
      )
      const cancelled = await cancelTool.execute({ command: 'sleep 10' }, { signal: controller.signal, agent: {} })
      assert.equal(cancelled.status, 'failed')
      assert.equal(cancelled.timedOut, false)
      assert.equal(cancelled.stdout.text, 'so far\n')
      assert.equal(cancelled.failure.code, 'CANCELLED')
      assert.equal(cancelled.failure.effectState, 'unknown')
      assert.equal(cancelled.failure.retry, 'never')
    } finally {
      fs.statSync = realStat
    }
  }

  const readErrorResult = await executeWithoutWindows(
    () => ({
      done: Promise.resolve({ exitCode: 0, signal: null }),
      collected: {
        stdout: { readFrom: () => { throw new Error('corrupt spill') } },
        stderr: { readFrom: () => ({ text: '', lossy: false }) },
      },
    }),
    { command: 'echo ok' },
  )
  assert.equal(readErrorResult.status, 'failed')
  assert.equal(readErrorResult.failure.code, 'SUBPROCESS_ERROR')
  assert.equal(readErrorResult.failure.effectState, 'unknown')
  assert.match(readErrorResult.failure.message, /stdout read failed: corrupt spill/)
})

test('Windows candidate probing handles Scoop precedence, quoted PATH, Git\\cmd, and SysWOW64', () => {
  const candidates = wellKnownCandidates({
    SCOOP: 'D:\\Scoop',
    ProgramData: 'D:\\ProgramData',
    ProgramFiles: 'D:\\Program Files',
  })
  const realGitIdx = candidates.indexOf('D:\\Scoop\\apps\\git\\current\\bin\\bash.exe')
  const shimIdx = candidates.indexOf('D:\\Scoop\\shims\\bash.exe')
  assert.ok(realGitIdx >= 0 && shimIdx > realGitIdx)
  assert.ok(candidates.includes('D:\\ProgramData\\chocolatey\\bin\\bash.exe'))

  const fromPath = pathCandidates({
    PATH: '"D:\\Git\\cmd";C:\\Tools\\bin;',
  })
  assert.deepEqual(fromPath, [
    'D:\\Git\\cmd\\bash.exe',
    'D:\\Git\\bin\\bash.exe',
    'D:\\Git\\usr\\bin\\bash.exe',
    'C:\\Tools\\bin\\bash.exe',
  ])

  assert.equal(isWslBashLauncher('C:\\Windows\\SysWOW64\\bash.exe', { windir: 'C:\\Windows' }, 'win32'), true)
})

test('dynamic schema, prompts, unavailable message, and apply warnings stay consistent', async () => {
  const customTool = createDefinition(stubContext('danger-full-access'), BASH, {
    bashPath: undefined,
    timeoutMs: 300_000,
    extraGuidance: '',
  })
  assert.equal(customTool.parameters.properties.timeoutMs.type, 'integer')
  assert.match(customTool.parameters.properties.timeoutMs.description, /Defaults to 300000; capped at 600000/)
  assert.match(customTool.parameters.properties.script_path.description, /drive-less POSIX paths/)
  assert.match(customTool.description, /D:\/repo/)
  assert.match(customTool.description, /spillPath/)

  const warns = []
  const seen = { registrations: [], sections: [] }
  const ctx = {
    logger: { info() {}, warn(msg) { warns.push(msg) } },
    get: () => undefined,
    effect(factory) { factory() },
    tools: {
      register(definition) {
        seen.registrations.push(definition)
        return () => {}
      },
    },
    systemPrompt: {
      getSectionOrder: () => 1000,
      section(section) {
        seen.sections.push(section)
        return () => {}
      },
    },
  }

  await onFakeWindows(
    () => apply(ctx, {
      bashPath: 'C:\\msys64\\usr\\bin\\bash.exe',
      timeoutMs: 0.5,
      extraGuidance: 'Always run pnpm -r test.',
    }),
    true,
  )
  assert.match(seen.sections[0].text, /MSYS_NO_PATHCONV=1/)
  assert.match(seen.sections[0].text, /D:\/repo/)
  assert.match(seen.sections[0].text, /Always run pnpm -r test\./)
  assert.ok(warns.some(msg => /ignored invalid timeoutMs 0\.5/.test(msg)))
  assert.ok(warns.some(msg => /sandboxPolicy service is not registered/.test(msg)))
  assert.ok(warns.some(msg => /resolved raw MSYS binary/.test(msg)))

  const { ctx: missingCtx, seen: missingSeen } = recordingContext()
  await onFakeWindows(() => apply(missingCtx, { bashPath: 'C:\\missing\\bash.exe' }), false)
  assert.match(missingSeen.sections[0].text, /^### win_bash is unavailable on this host/)
  assert.match(missingSeen.sections[0].text, /did not register `win_bash`/)
})


test('leading cd commands attach a non-blocking soft reminder without changing status', async () => {
  const redundantCases = [
    'cd C:/ws && git status',
    'cd /c/ws && git status',
    'cd "C:\\ws"; pwd',
    'cd .\ngit status',
  ]
  for (const command of redundantCases) {
    const result = await executeWithoutWindows(
      () => handleFor({ exitCode: 0, signal: null }),
      { command },
    )
    assert.equal(result.status, 'completed')
    assert.match(result.note, /^redundant "cd .*" — win_bash already runs in C:\\ws/)
    assert.match(renderResult(result), /\[exit code: 0\]\n\[note: redundant/)
  }

  const otherDir = await executeWithoutWindows(
    () => handleFor({ exitCode: 0, signal: null }),
    { command: 'cd sub && npm test' },
  )
  assert.equal(otherDir.status, 'completed')
  assert.match(otherDir.note, /^avoid leading "cd sub" — win_bash starts in C:\\ws; pass workdir/)
  assert.match(renderResult(otherDir), /\[note: avoid leading "cd sub"/)

  const skippedCases = [
    { command: 'git status' },
    { command: '(cd sub && npm test)' },
    { command: 'cd a && npm test && cd ../b && npm test' },
    { command: 'cd "$DIR" && npm test' },
    { command: 'cd ~/proj && git status' },
    { command: 'cd sub || exit 1' },
    { command: 'cd - && pwd' },
    { script_path: 'scripts/run.sh' },
  ]
  for (const args of skippedCases) {
    const result = await executeWithoutWindows(
      () => handleFor({ exitCode: 0, signal: null }),
      args,
    )
    assert.equal(result.status, 'completed')
    assert.equal(result.note, undefined)
  }

  const failed = await executeWithoutWindows(
    () => handleFor(new Error('stream broke')),
    { command: 'cd C:/ws && git status' },
  )
  assert.equal(failed.failure.code, 'SUBPROCESS_ERROR')
  assert.equal(failed.note, undefined)
})

test('shell file-op commands attach a non-blocking soft reminder without false positives', async () => {
  const triggerCases = [
    ['ls common packages helpers;echo ---;ls -a packages', /^avoid "ls" in win_bash — use the glob tool instead/],
    ['find . -name "*.ts"', /^avoid "find" in win_bash — use the glob tool instead/],
    ['git ls-files | grep foo', /^avoid "git ls-files" in win_bash — use the glob tool instead/],
    ['grep -rn foo src/', /^avoid "grep" in win_bash — use the grep tool instead/],
    ['rg bar', /^avoid "rg" in win_bash — use the grep tool instead/],
    ['git -C repo grep foo', /^avoid "git grep" in win_bash — use the grep tool instead/],
    ['LC_ALL=C cat a.js', /^avoid "cat" in win_bash — use the read tool instead/],
    ['head -n 20 a.js', /^avoid "head" in win_bash — use the read tool instead/],
    ['sed -i "s/a/b/" a.js', /^avoid "sed" in win_bash — use the edit tool instead/],
    ['cat <<\'EOF\' > out.txt\nhi\nEOF', /^avoid "cat" in win_bash — use the write tool instead/],
    ['node -e "console.log(fs.readFileSync(\'a.js\',\'utf8\'))"', /^avoid "node -e" in win_bash — use the read\/write\/glob tools instead/],
    ['python3 -c "print(open(\'a.txt\').read())"', /^avoid "python -c" in win_bash — use the read\/write\/glob tools instead/],
  ]
  for (const [command, expected] of triggerCases) {
    const result = await executeWithoutWindows(
      () => handleFor({ exitCode: 0, signal: null }),
      { command },
    )
    assert.equal(result.status, 'completed', command)
    assert.equal(result.exitCode, 0, command)
    assert.match(result.note, expected, command)
    assert.match(renderResult(result), /\[exit code: 0\]\n\[note: avoid /, command)
  }

  const combined = await executeWithoutWindows(
    () => handleFor({ exitCode: 0, signal: null }),
    { command: 'cd C:/ws && grep foo a.js' },
  )
  assert.equal(combined.status, 'completed')
  assert.match(combined.note, /redundant "cd C:\/ws" .* avoid "grep" in win_bash — use the grep tool instead/)
  assert.match(renderResult(combined), /\[exit code: 0\]\n\[note: redundant .* avoid "grep"/)

  const skippedCases = [
    { command: 'git status' },
    { command: 'git log --oneline | grep fix' },
    { command: 'npm ls | grep react' },
    { command: 'npm test | grep FAIL' },
    { command: 'make > build.log 2>&1' },
    { command: 'git commit -m "fix: avoid ls; grep"' },
    { command: 'git commit -F - <<\'EOF\'\nmention ls\ngrep foo\nEOF' },
    { command: 'cat <<\'EOF\' | jq .\n{}\nEOF' },
    { command: 'node -e "console.log(process.version)"' },
    { command: 'python -c "import sys; print(sys.version)"' },
    { script_path: 'scripts/run.sh' },
  ]
  for (const args of skippedCases) {
    const result = await executeWithoutWindows(
      () => handleFor({ exitCode: 0, signal: null }),
      args,
    )
    assert.equal(result.status, 'completed', JSON.stringify(args))
    assert.equal(result.note, undefined, JSON.stringify(args))
  }

  const failed = await executeWithoutWindows(
    () => handleFor(new Error('stream broke')),
    { command: 'grep foo a.js' },
  )
  assert.equal(failed.failure.code, 'SUBPROCESS_ERROR')
  assert.equal(failed.note, undefined)
})
