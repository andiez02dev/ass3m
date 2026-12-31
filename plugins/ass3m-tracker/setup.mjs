import { migrationNotice } from '../../ass3m/ui/config.mjs'
import { execFile as nodeExecFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const defaultExecFile = promisify(nodeExecFile)
const DEFAULT_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const INSTALL_GUIDE_URL = 'https://github.com/andiez02dev/ass3m#install'

const AGENT_INFO = {
  claude: { bin: 'claude', label: 'Claude Code', url: 'https://docs.anthropic.com/en/docs/claude-code/overview' },
  codex: { bin: 'codex', label: 'Codex', url: 'https://github.com/openai/codex' },
  antigravity: { bin: 'agy', label: 'Antigravity', url: 'https://antigravity.google' }
}

function shellQuote(arg) {
  const str = String(arg)
  if (/^[A-Za-z0-9._/=-]+$/.test(str)) return str
  return `'${str.replace(/'/g, "'\\''")}'`
}

function buildEnv(baseEnv, home) {
  const env = { ...baseEnv }
  delete env.ORCA_ENVIRONMENT
  delete env.ORCA_PAIRING_CODE
  delete env.ORCA_REMOTE_PAIRING
  env.HOME = home
  const bin = join(home, '.local/bin')
  const cli = baseEnv.ORCA_CLI_COMMAND || (process.platform === 'darwin' && process.resourcesPath
    ? join(process.resourcesPath, 'bin', 'orca') : '')
  env.PATH = [bin, isAbsolute(cli) && dirname(cli), baseEnv.PATH || '/usr/bin:/bin'].filter(Boolean).join(':')
  return env
}

async function defaultFindExecutable(binName, pathEnv) {
  const dirs = String(pathEnv || '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = join(dir, binName)
    try {
      const st = await stat(candidate)
      if (!st.isFile()) continue
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // continue
    }
  }
  return null
}

function parseModelsConf(text) {
  const roles = new Map()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^([A-Z][A-Z0-9_]*)_(AGENT|MODEL|EFFORT)=(.+)$/.exec(line)
    if (!match) continue
    const role = match[1].toLowerCase()
    const field = match[2]
    const value = match[3].trim().replace(/^['"]|['"]$/g, '')
    if (!roles.has(role)) roles.set(role, { lines: [] })
    roles.get(role)[field.toLowerCase()] = value
    roles.get(role).lines.push(line)
  }
  return roles
}

function deriveCheckoutPath(links) {
  const first = links?.[0]
  if (!first?.target) return null
  const target = first.target
  for (const suffix of ['/bin/ass3m', '/ass3m', '/agents/ass3m']) {
    if (target.endsWith(suffix)) return target.slice(0, -suffix.length) || '/'
  }
  return target
}

function isSafePackageResume(pendingArgs) {
  if (!Array.isArray(pendingArgs) || !pendingArgs.length) return false
  if (pendingArgs.includes('--copy')) return true
  if (pendingArgs.length === 1 && pendingArgs[0] === '--uninstall') return true
  if (pendingArgs.length === 2 && pendingArgs[0] === '--restore') return true
  return false
}

export function createSetup({
  packageRoot = DEFAULT_PACKAGE_ROOT,
  home = process.env.HOME || homedir(),
  platform = process.platform,
  env: baseEnv = process.env,
  execFile = defaultExecFile,
  findExecutable = defaultFindExecutable,
  lock = { busy: false },
  timeoutMs = 90000
} = {}) {
  const env = buildEnv(baseEnv, home)
  const installScript = join(packageRoot, 'install.sh')
  const packagedVersionPath = join(packageRoot, 'ass3m/VERSION')
  const packagedModelsPath = join(packageRoot, 'ass3m/models.conf')
  const liveVersionPath = join(home, '.orca/ass3m/runtime/VERSION')
  const liveModelsPath = join(home, '.orca/ass3m/models.conf')

  async function readOptionalText(path) {
    try {
      return (await readFile(path, 'utf8')).trim()
    } catch {
      return null
    }
  }

  async function hasXcodeClt() {
    try {
      await execFile('/usr/bin/xcode-select', ['-p'], { env, timeout: 5000 })
      return true
    } catch (error) {
      return error.code === 'ENOENT'
    }
  }

  async function probeRuntimeTool(id, label, required) {
    const resolved = await findExecutable(id, env.PATH)
    if (!resolved) {
      return { id, label, required, ok: false, path: null, xcodeInstall: false }
    }
    if ((resolved === '/usr/bin/python3' || resolved === '/usr/bin/git') && !(await hasXcodeClt())) {
      return { id, label, required, ok: false, path: resolved, xcodeInstall: true, command: 'xcode-select --install' }
    }
    try {
      await execFile(resolved, ['--version'], { env, timeout: 5000 })
      return { id, label, required, ok: true, path: resolved, xcodeInstall: false }
    } catch {
      return { id, label, required, ok: false, path: resolved, xcodeInstall: false }
    }
  }

  async function probeTools() {
    // Check zsh and python3 first before anything can invoke install.sh.
    const zsh = await probeRuntimeTool('zsh', 'zsh', true)
    const python3 = await probeRuntimeTool('python3', 'Python 3', true)
    const git = await probeRuntimeTool('git', 'Git', false)

    const liveModels = await readOptionalText(liveModelsPath)
    const packagedModels = await readOptionalText(packagedModelsPath)
    const parsedRoles = parseModelsConf(liveModels ?? packagedModels ?? '')
    const agentIds = [...new Set(
      [...parsedRoles.values()]
        .map(r => (r.agent === 'agy' ? 'antigravity' : r.agent))
        .filter(a => a && Object.hasOwn(AGENT_INFO, a))
    )]

    const agentTools = []
    for (const id of agentIds) {
      const info = AGENT_INFO[id]
      const resolved = await findExecutable(info.bin, env.PATH)
      agentTools.push({
        id,
        label: info.label,
        required: false,
        ok: Boolean(resolved),
        path: resolved,
        url: info.url
      })
    }

    const skillPath = join(home, '.agents/skills/orchestration/SKILL.md')
    const hasSkill = await stat(skillPath).then(s => s.isFile()).catch(() => false)
    const skillTool = {
      id: 'orchestration',
      label: 'Orca orchestration skill',
      required: false,
      ok: hasSkill,
      path: hasSkill ? skillPath : null,
      command: 'orca skills install --skill orchestration --skill orca-cli'
    }

    return {
      tools: [zsh, python3, git, ...agentTools, skillTool],
      blockedTools: !zsh.ok || !python3.ok
    }
  }

  function makePreviewId(packageVersion, rawPreview) {
    return createHash('sha256')
      .update(JSON.stringify({ packageRoot, packageVersion, preview: rawPreview }))
      .digest('hex')
  }

  async function runCheck() {
    const installed = await lstat(join(home, '.local/bin/ass3m')).then(() => true, () => false)
    const packageVersion = (await readOptionalText(packagedVersionPath)) || 'unknown'
    // On macOS the dry run checks v3 ownership after the command line tools probe.
    const notice = await migrationNotice(home, { checkLegacy: platform !== 'darwin' })
    if (notice) return { ...notice, platform, installed, packageVersion, previewId: makePreviewId(packageVersion, notice) }
    const installedVersion = await readOptionalText(liveVersionPath)

    if (platform !== 'darwin') {
      return {
        state: 'unsupported',
        platform,
        installed,
        packageVersion,
        installedVersion,
        installGuideUrl: INSTALL_GUIDE_URL,
        tools: [],
        blockedTools: false,
        previewId: makePreviewId(packageVersion, { state: 'unsupported', platform, installed })
      }
    }

    const { tools, blockedTools } = await probeTools()
    if (blockedTools) {
      return {
        state: 'tools-missing',
        installed,
        platform,
        packageVersion,
        installedVersion,
        tools,
        blockedTools: true,
        changes: [],
        kept: [],
        previewId: makePreviewId(packageVersion, { state: 'tools-missing' })
      }
    }

    let stdout = ''
    let stderr = ''
    let raw
    try {
      const result = await execFile('/bin/zsh', [installScript, '--copy', '--plugin', '--dry-run'], {
        cwd: home,
        env,
        timeout: timeoutMs
      })
      stdout = result.stdout || ''
      stderr = result.stderr || ''
      const lastLine = stdout.trim().split(/\r?\n/).pop() || ''
      raw = JSON.parse(lastLine)
    } catch (error) {
      const message = (error.stderr || error.stdout || error.message || 'Setup check failed.').trim()
      return {
        state: 'blocked',
        installed,
        platform,
        packageVersion,
        installedVersion,
        tools,
        blockedTools: false,
        error: message,
        previewId: makePreviewId(packageVersion, { state: 'blocked', error: message })
      }
    }

    if (raw.state === 'missing') {
      // A preview can list removable files and exit 1 when some files must be kept.
      const removal = await execFile('/bin/zsh', [installScript, '--uninstall', '--plugin', '--dry-run'], {
        cwd: home,
        env,
        timeout: timeoutMs
      }).catch(error => error)
      try {
        const changes = JSON.parse(removal.stdout.trim().split(/\r?\n/).pop()).changes
        raw.partial = Array.isArray(changes) && changes.length > 0
      } catch {
        raw.partial = false
      }
    }

    const previewId = makePreviewId(packageVersion, raw)
    if (['legacy', 'migration-pending'].includes(raw.state)) return { ...raw, platform, installed, packageVersion, previewId }
    if (raw.state === 'interrupted') {
      const pendingArgs = Array.isArray(raw.pendingArgs) ? raw.pendingArgs : []
      if (pendingArgs.length === 2 && pendingArgs[0] === '--copy' && pendingArgs[1] === '--plugin') {
        return {
          state: 'interrupted-install',
          platform,
          packageVersion,
          installedVersion,
          tools,
          blockedTools: false,
          pendingArgs,
          previewId
        }
      }
      if (pendingArgs.length === 2 && pendingArgs[0] === '--uninstall' && pendingArgs[1] === '--plugin') {
        return {
          state: 'interrupted-remove',
          platform,
          packageVersion,
          installedVersion,
          tools,
          blockedTools: false,
          pendingArgs,
          previewId
        }
      }
      const safePkg = isSafePackageResume(pendingArgs)
      const resumeCommand = safePkg
        ? [shellQuote(installScript), ...pendingArgs.map(shellQuote)].join(' ')
        : ['./install.sh', ...pendingArgs.map(shellQuote)].join(' ')
      return {
        state: 'interrupted-terminal',
        platform,
        packageVersion,
        installedVersion,
        tools,
        blockedTools: false,
        pendingArgs,
        fromCheckout: !safePkg,
        resumeCommand,
        previewId
      }
    }

    if (raw.state === 'linked') {
      const links = Array.isArray(raw.links) ? raw.links : []
      return {
        state: 'linked',
        platform,
        packageVersion,
        installedVersion,
        tools,
        blockedTools: false,
        links,
        deadLinks: links.filter(l => !l.exists),
        checkout: deriveCheckoutPath(links),
        previewId
      }
    }

    const liveModels = await readOptionalText(liveModelsPath)
    const packagedModels = await readOptionalText(packagedModelsPath)
    const modelsKept = Boolean(liveModels !== null && liveModels !== packagedModels)
    const changes = Array.isArray(raw.changes) ? raw.changes : []
    const kept = Array.isArray(raw.kept) ? raw.kept : []

    return {
      state: raw.state,
      ...(raw.state === 'missing' && { partial: raw.partial }),
      platform,
      packageVersion,
      installedVersion,
      tools,
      blockedTools: false,
      changes,
      kept,
      replaces: changes.some(c => c.replaces),
      modelsKept,
      previewId
    }
  }

  async function checkMissingRoles() {
    const packagedModels = await readOptionalText(packagedModelsPath)
    if (!packagedModels) return []
    const roles = parseModelsConf(packagedModels)
    const missing = []
    const cli = join(home, '.local/bin/ass3m')
    for (const [role, info] of roles) {
      try {
        await execFile(cli, ['model', role], { cwd: home, env, timeout: 10000 })
      } catch {
        missing.push({ role, lines: info.lines })
      }
    }
    return missing
  }

  async function handle(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, message: 'Invalid Setup action.' }
    }
    const { action } = input
    const allowedFields = {
      check: ['action'],
      install: ['action', 'previewId'],
      resume: ['action', 'previewId'],
      remove: ['action', 'previewId', 'confirmed']
    }[action]
    if (!allowedFields || Object.keys(input).some(k => !allowedFields.includes(k))) {
      return { ok: false, message: 'Invalid Setup action.' }
    }
    if (action === 'check') {
      return { ok: true, setup: await runCheck() }
    }
    if (typeof input.previewId !== 'string' || !input.previewId) {
      return { ok: false, message: 'Invalid Setup preview.' }
    }
    if (action === 'remove' && input.confirmed !== true) {
      return { ok: false, message: 'Confirm removal before deleting ASS3M files.' }
    }
    if (lock.busy) {
      return { ok: false, tone: 'neutral', message: 'A Tracker action is already in progress.' }
    }
    lock.busy = true
    try {
      const current = await runCheck()
      if (current.previewId !== input.previewId) {
        return {
          ok: false,
          stale: true,
          tone: 'neutral',
          message: 'Setup state changed since the preview. Review the updated page and try again.',
          setup: current
        }
      }
      if (action === 'install' || action === 'resume') {
        const validStates = action === 'install' ? ['missing', 'update'] : ['interrupted-install']
        if (!validStates.includes(current.state)) {
          return { ok: false, message: 'Setup cannot run in the current state.', setup: current }
        }
        try {
          await execFile('/bin/zsh', [installScript, '--copy', '--plugin'], {
            cwd: home,
            env,
            timeout: timeoutMs
          })
        } catch (error) {
          const after = await runCheck()
          const detail = error.stderr?.trim() || 'Setup stopped before it finished.'
          return { ok: false, message: detail, setup: after }
        }
        const missingRoles = await checkMissingRoles()
        const after = await runCheck()
        return {
          ok: true,
          message: action === 'resume' ? 'ASS3M setup resumed and completed.' : 'ASS3M is ready.',
          missingRoles,
          setup: after
        }
      }

      if (action === 'remove') {
        if (!['ready', 'update', 'interrupted-remove'].includes(current.state) && !current.partial) {
          return { ok: false, message: 'Remove is only available for an installed copy.', setup: current }
        }
        let stdout = ''
        let stderr = ''
        let failure
        try {
          const res = await execFile('/bin/zsh', [installScript, '--uninstall', '--plugin'], {
            cwd: home,
            env,
            timeout: timeoutMs
          })
          stdout = res.stdout || ''
          stderr = res.stderr || ''
        } catch (error) {
          failure = error
          stdout = error.stdout || ''
          stderr = error.stderr || ''
        }
        const after = await runCheck()
        const savedMatch = /^saved model settings (.+)$/m.exec(stdout)
        const savedModelsPath = savedMatch ? savedMatch[1].trim() : null
        const keptFiles = []
        for (const line of stdout.split(/\r?\n/)) {
          const m = /^preserved instructions (.+)$/.exec(line.trim())
          if (m) keptFiles.push(m[1].trim())
        }
        for (const line of stderr.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed || trimmed.startsWith('Installer:') || trimmed.endsWith(': managed entry already absent')) continue
          const colon = trimmed.indexOf(': ')
          if (colon > 0 && trimmed.startsWith('/')) keptFiles.push(trimmed.slice(0, colon))
        }
        const unchanged = failure && after.previewId === current.previewId
        const stopped = after.state === 'interrupted-remove' || (failure && (failure.code !== 1 || /^Installer:/m.test(stderr)))
        // Setup replaces a changed runtime, but not one that personal instructions link into.
        const updateBeforeRemove = /\/\.orca\/ass3m\/runtime: unowned or changed; retained$/m.test(stderr)
        if (unchanged || stopped) {
          let message = 'Remove stopped before it finished.'
          if (unchanged && !failure.signal && after.state !== 'interrupted-remove') {
            message = stderr.trim()
            if (!/nothing was removed/i.test(message)) message = (message + ' Nothing was removed.').trim()
          }
          return {
            ok: false,
            removed: false,
            savedModelsPath,
            keptFiles,
            updateBeforeRemove: false,
            message,
            setup: after
          }
        }
        return {
          ok: true,
          removed: true,
          savedModelsPath,
          keptFiles,
          updateBeforeRemove,
          message: keptFiles.length ? 'Removed. Some files were kept.' : 'ASS3M files removed.',
          setup: after
        }
      }
      return { ok: false, message: 'Invalid Setup action.' }
    } finally {
      lock.busy = false
    }
  }

  return { handle, check: runCheck }
}

export function registerSetup(orca, options) {
  const setup = createSetup(options)
  orca.panels.handle('tracker.setup', input => setup.handle(input))
  return setup
}
