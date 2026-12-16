import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function stamp(path) {
  const stat = await lstat(path, { bigint: true }).catch(() => null)
  if (!stat || !(stat.isFile() || stat.isDirectory())) return null
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
}

export async function classify(path, cache, now) {
  const marker = await stamp(join(path, '.git'))
  const cached = cache.get(path)
  if (cached && cached.marker === marker && now < cached.expires &&
      cached.headStamp === await stamp(cached.head)) return cached
  cache.delete(path)
  try {
    const { stdout } = await run('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir',
      '--symbolic-full-name', '--revs-only', 'HEAD'],
      { timeout: 2000 })
    const [root, dir, common, refName] = stdout.trimEnd().split('\n')
    if (!root || !dir || !common) return null

    const linked = dir !== common
    const head = join(dir, 'HEAD')
    const headStamp = await stamp(head)
    let branch = refName?.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : ''
    if (!refName) { // An unborn branch has a symbolic HEAD but no revision yet.
      try {
        const ref = await run('git', ['-C', path, 'symbolic-ref', '--quiet', 'HEAD'], { timeout: 2000 })
        branch = ref.stdout.trimEnd().replace(/^refs\/heads\//, '')
      } catch (error) {
        if (error.code !== 1) throw error // symbolic-ref exits 1 for detached HEAD.
      }
    }
    // Recheck occasionally even if only Git's shared administrative files changed.
    const result = { marker, root, common, linked, branch, head, headStamp, expires: now + 60000 }
    if (marker && headStamp) cache.set(path, result)
    return result
  } catch {
    return null
  }
}
