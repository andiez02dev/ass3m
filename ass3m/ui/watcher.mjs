import { watch } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { inspectFlowDir, listWorktrees } from './flow.mjs'

async function directoryStamp(dirPath) {
  let entries
  try {
    entries = await readdir(dirPath)
  } catch {
    return 'absent'
  }
  entries.sort()
  const parts = []
  for (const name of entries) {
    if (name.startsWith('.review-')) continue
    try {
      const st = await lstat(join(dirPath, name))
      parts.push(`${name}:${st.mode}:${st.size}:${Math.trunc(st.mtimeMs)}`)
    } catch {
      parts.push(`${name}:gone`)
    }
  }
  return parts.join('|')
}

export function createFlowWatcher({
  repo,
  verify,
  onUnavailable,
  onChange,
  debounceMs = 100,
  pollIntervalMs = 2500
}) {
  const watchers = new Map()
  let closed = false
  let debounceTimer = null
  let pollTimer = null
  let syncing = false
  let pendingSync = false
  let pendingForce = false
  let pendingReason = null
  let lastFingerprint = null

  function emitDebounced(reason) {
    if (closed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (closed) return
      syncAndCheck(true, reason)
    }, debounceMs)
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref()
  }

  function unwatchDir(dirPath) {
    const existing = watchers.get(dirPath)
    if (!existing) return
    watchers.delete(dirPath)
    try {
      existing.close()
    } catch {
      // Ignore close errors
    }
  }

  function watchDir(dirPath, kind) {
    if (closed || watchers.has(dirPath)) return
    try {
      const watcher = watch(dirPath, { persistent: false }, (_eventType, filename) => {
        if (closed) return
        if (kind === 'worktree-root' && filename && filename !== '.flow') {
          return
        }
        emitDebounced(`${kind}:${filename || 'change'}`)
      })
      watcher.on('error', () => {
        if (watchers.get(dirPath) === watcher) unwatchDir(dirPath)
      })
      if (typeof watcher.unref === 'function') watcher.unref()
      watchers.set(dirPath, watcher)
    } catch {
      // Directory may have vanished or hit platform watch limit; periodic poll covers it.
    }
  }

  async function runSingleScan(forceNotify, reason) {
    try {
      await verify()
    } catch (err) {
      if (!closed) onUnavailable()
      throw err
    }
    if (closed) return
    const snapshot = await listWorktrees(repo)
    if (closed) return
    const desiredDirs = new Map()
    const fpParts = []

    for (const wt of snapshot.worktrees) {
      if (closed) return
      let wtReal = null
      try {
        const st = await lstat(wt.path)
        if (!st.isSymbolicLink() && st.isDirectory()) {
          wtReal = await realpath(wt.path)
        }
      } catch {
        wtReal = null
      }

      let flowStamp = 'none'
      let testStamp = 'none'
      if (wtReal && wt.phase !== 'unavailable') {
        desiredDirs.set(wtReal, 'worktree-root')
        const flowCheck = await inspectFlowDir(wtReal)
        if (flowCheck.state === 'valid') {
          desiredDirs.set(flowCheck.flowPath, 'flow')
          flowStamp = await directoryStamp(flowCheck.flowPath)

          const testDir = join(flowCheck.flowPath, 'test')
          try {
            const testSt = await lstat(testDir)
            if (!testSt.isSymbolicLink() && testSt.isDirectory()) {
              const testReal = await realpath(testDir)
              if (testReal === testDir) {
                desiredDirs.set(testReal, 'flow-test')
                testStamp = await directoryStamp(testReal)
              }
            }
          } catch {
            testStamp = 'none'
          }
        } else {
          flowStamp = flowCheck.state
        }
      }

      fpParts.push(
        `${wt.id}:${wt.branch || ''}:${wt.headSha || ''}:${wt.phase}:${wt.reviewVerdict || ''}:${wt.testerResult || ''}:${flowStamp}:${testStamp}`
      )
    }

    if (closed) return
    for (const existingDir of [...watchers.keys()]) {
      if (!desiredDirs.has(existingDir)) {
        unwatchDir(existingDir)
      }
    }
    for (const [dirPath, kind] of desiredDirs.entries()) {
      watchDir(dirPath, kind)
    }

    const nextFingerprint = fpParts.join('\n')
    const hadPrevious = lastFingerprint !== null
    const changed = hadPrevious && nextFingerprint !== lastFingerprint
    lastFingerprint = nextFingerprint

    if (!closed && (forceNotify || changed)) {
      onChange({
        reason: reason || 'poll',
        at: new Date().toISOString()
      })
    }
  }

  async function syncAndCheck(forceNotify, reason) {
    if (closed) return
    if (syncing) {
      pendingSync = true
      pendingForce = pendingForce || Boolean(forceNotify)
      pendingReason = reason || pendingReason
      return
    }
    syncing = true
    let nextForce = Boolean(forceNotify)
    let nextReason = reason
    try {
      while (!closed) {
        pendingSync = false
        pendingForce = false
        pendingReason = null
        try {
          await runSingleScan(nextForce, nextReason)
        } catch {
          // Ignore transient git/fs errors during background refresh
        }
        if (!pendingSync) break
        nextForce = pendingForce
        nextReason = pendingReason
      }
    } finally {
      syncing = false
    }
  }

  async function start() {
    await runSingleScan(false, 'init')
    if (closed) return
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        syncAndCheck(false, 'poll')
      }, pollIntervalMs)
      if (typeof pollTimer.unref === 'function') pollTimer.unref()
    }
  }

  function close() {
    closed = true
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    for (const dirPath of [...watchers.keys()]) {
      unwatchDir(dirPath)
    }
  }

  return {
    start,
    close
  }
}
