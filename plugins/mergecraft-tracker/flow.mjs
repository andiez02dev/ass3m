import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const phases = new Set(['planned', 'building', 'built', 'review-pass', 'changes'])

async function header(file, boundary = /^## /m, requireComplete = false) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Invalid flow file')
    const bytes = Buffer.alloc(16384)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const text = bytes.toString('utf8', 0, bytesRead)
    const complete = bytesRead < stat.size ? text.slice(0, text.lastIndexOf('\n') + 1) : text
    if (requireComplete && bytesRead < stat.size && !boundary.test(complete)) return ''
    return complete.split(boundary, 1)[0]
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  } finally {
    await handle?.close()
  }
}

export async function progress(path, selected) {
  const flow = join(path, '.flow')
  try {
    if (!(await lstat(flow)).isDirectory()) return null
  } catch {
    return null
  }
  try {
    const plan = await header(join(flow, 'plan.md'))
    const phase = /^Status:[ \t]*(.*)$/m.exec(plan)?.[1].trim()
    const baseHeaders = selected ? [...plan.matchAll(/^Base branch:[ \t]*(.*)$/gm)] : []
    const base = baseHeaders.length === 1 ? baseHeaders[0][1].trim().replace(/^refs\/heads\//, '') : ''
    return { phase: phases.has(phase) ? phase : plan ? 'unknown' : 'no plan', base }
  } catch {
    return { phase: 'unavailable' }
  }
}

async function latestReport(root, pattern, fallback) {
  const flow = join(root, '.flow')
  if (await realpath(flow) !== flow) throw new Error('Invalid flow directory')
  let latest = fallback
  for (const name of await readdir(flow)) {
    if (pattern.test(name) && (!latest || name.length > latest.length ||
        (name.length === latest.length && name > latest))) latest = name
  }
  return latest && join(flow, latest)
}

async function commitState(root, sha) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return 'unverified'
  // A commit or amend can move a branch without changing its symbolic HEAD file.
  const { stdout } = await run('git', ['rev-parse', '--show-toplevel', '--revs-only',
    'HEAD^{commit}', sha + '^{commit}'], { cwd: root, timeout: 2000 })
  const [top, head, verified] = stdout.trimEnd().split('\n')
  if (top !== root || verified !== sha) return 'unverified'
  return head === sha ? 'current' : 'outdated'
}

export async function latestReview(root) {
  try {
    const latest = await latestReport(root, /^review-r[1-9][0-9]*\.md$/, 'review.md')
    const review = await header(latest, /^ {0,3}##(?:[ \t]|$)|^Blocking findings:[ \t]*\r?$/m)
    const verdicts = [...review.matchAll(/^Verdict:[ \t]*(.*)$/gm)]
    const shas = [...review.matchAll(/^Reviewed SHA:[ \t]*(.*)$/gm)]
    const sha = shas.length === 1 ? shas[0][1].trim().toLowerCase() || null : null
    const verdict = verdicts.length === 1 ? verdicts[0][1].trim() || null : null
    const state = verdict === 'PASS' && sha ? await commitState(root, sha) : 'unverified'
    if (!review && !(await lstat(latest).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    }))) return null
    return { verdict, sha, state }
  } catch {
    return { verdict: null, sha: null, state: 'unverified' }
  }
}

export async function reviewPhase(root, review) {
  const state = (review === undefined ? await latestReview(root) : review)?.state ?? 'unverified'
  return state === 'current' ? 'review-pass' : 'review-' + state
}

export async function testerResult(root) {
  try {
    const latest = await latestReport(root, /^test-report-[1-9][0-9]*\.md$/)
    if (!latest) return undefined
    const report = await header(latest, /^ {0,3}##(?:[ \t]|$)/m, true)
    const results = [...report.matchAll(/^Result:[ \t]*(.*)$/gm)]
    const shas = [...report.matchAll(/^Tested SHA:[ \t]*(.*)$/gm)]
    const result = results[0]?.[1].trim()
    if (results.length !== 1 || !['PASS', 'FAIL', 'BLOCKED'].includes(result) || shas.length !== 1) return 'unverified'
    const state = await commitState(root, shas[0][1].trim().toLowerCase())
    if (state === 'current') return result
    return state === 'outdated' ? result + ' (outdated)' : 'unverified'
  } catch {
    return 'unverified'
  }
}
