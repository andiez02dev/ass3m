import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export const WORKTREE_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

export const VALID_PLAN_PHASES = new Set(['planned', 'building', 'built', 'review-pass', 'changes'])

export const PHASE_LABELS = Object.freeze({
  planned: 'Planned',
  building: 'Building',
  built: 'Built',
  changes: 'Changes requested',
  'review-pass': 'Review passed',
  'review-outdated': 'Review outdated',
  'review-unverified': 'Review unverified',
  'no plan': 'No plan',
  unavailable: 'Unavailable',
  unknown: 'Unknown'
})

export const ALLOWED_IMAGE_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif']
])

export const REVIEW_FILE_RE = /^(?:review-r[1-9][0-9]*\.md|review\.md)$/
export const NUMBERED_REVIEW_RE = /^review-r([1-9][0-9]*)\.md$/
export const TEST_REPORT_RE = /^test-report-([1-9][0-9]*)\.md$/

const HEADER_CAP_BYTES = 16384
const MARKDOWN_CAP_BYTES = 524288
const PLAN_BOUNDARY = /^## /m
const REVIEW_BOUNDARY = /^ {0,3}##(?:[ \t]|$)|^Blocking findings:[ \t]*$/m
const TEST_BOUNDARY = /^ {0,3}##(?:[ \t]|$)/m
const OPEN_NOFOLLOW_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK || 0)

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function worktreeId(realOrResolvedPath) {
  return createHash('sha256').update(realOrResolvedPath).digest('hex').slice(0, 12)
}

export function isNeedsAttention(phase, testerResult) {
  if (['changes', 'review-outdated', 'review-unverified', 'unavailable', 'unknown'].includes(phase)) {
    return true
  }
  return typeof testerResult === 'string' && /^(?:FAIL|BLOCKED|unverified)/.test(testerResult)
}

function normalizeNewlines(text) {
  return text.replace(/\r\n?|[\u2028\u2029]/g, '\n')
}

function singleHeaderValue(headerText, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^${escaped}:[ \\t]*(.*)$`, 'gm')
  const matches = [...headerText.matchAll(re)]
  return matches.length === 1 ? matches[0][1].trim() : null
}

function firstHeaderValue(headerText, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^${escaped}:[ \\t]*(.*)$`, 'm')
  const match = re.exec(headerText)
  return match ? match[1].trim() : null
}

function compareNumberedNamesDesc(a, b) {
  if (a.length !== b.length) return b.length - a.length
  return a < b ? 1 : a > b ? -1 : 0
}

const gitEnvironmentKeys = new Set([
  'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_OPTIONAL_LOCKS'
])

export function gitEnvironment(env) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !key.startsWith('GIT_') || gitEnvironmentKeys.has(key)
  ))
  if (clean.GIT_CONFIG_GLOBAL) clean.GIT_CONFIG_GLOBAL = resolve(clean.GIT_CONFIG_GLOBAL)
  return Object.freeze(clean)
}

export async function checkoutIdentity(cwd, env, timeout = 3000) {
  const { stdout } = await run('git', [
    '-C', cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'
  ], { env, timeout, maxBuffer: 1024 * 1024 })
  const [root, commonDir] = stdout.trimEnd().split('\n')
  return { root: await realpath(root), commonDir: await realpath(commonDir) }
}

export async function discoverRepo(cwd, env = gitEnvironment(process.env), { registered = false, timeout = 3000 } = {}) {
  const invocation = await realpath(cwd).catch(() => resolve(cwd))
  const checkout = await checkoutIdentity(invocation, env, timeout).catch(() => null)
  if (registered && checkout?.root !== invocation) return null

  let commonDir = checkout?.commonDir
  if (!commonDir) {
    commonDir = await run('git', ['-C', invocation, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      env, timeout, maxBuffer: 1024 * 1024
    }).then(({ stdout }) => realpath(stdout.trimEnd())).catch(() => null)
  }
  if (!commonDir) {
    const err = new Error(`Not inside a Git repository: ${cwd}`)
    err.code = 'ENOTGIT'
    throw err
  }
  const records = await parsePorcelainWorktrees(invocation, env, timeout)
  const primary = records[0] && await checkoutIdentity(records[0].wtPath, env, timeout).catch(() => null)
  const root = (primary?.commonDir === commonDir && primary.root) || checkout?.root || invocation
  const rawName = basename(root)
  const name = rawName.endsWith('.git') && rawName.length > 4 ? rawName.slice(0, -4) : rawName
  return { name, root, commonDir, env, bare: !checkout && primary?.commonDir !== commonDir }
}

export async function inspectFlowDir(worktreeRealPath) {
  const flowPath = join(worktreeRealPath, '.flow')
  let st
  try {
    st = await lstat(flowPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { state: 'absent', flowPath: null }
    return { state: 'invalid', flowPath: null }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { state: 'invalid', flowPath: null }
  }
  try {
    const resolved = await realpath(flowPath)
    if (resolved !== flowPath) return { state: 'invalid', flowPath: null }
    return { state: 'valid', flowPath: resolved }
  } catch {
    return { state: 'invalid', flowPath: null }
  }
}

async function readSafeHeader(filePath, boundary, requireComplete = false) {
  let handle
  try {
    handle = await open(filePath, OPEN_NOFOLLOW_FLAGS)
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Invalid flow file')
    const buf = Buffer.alloc(HEADER_CAP_BYTES)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const raw = buf.toString('utf8', 0, bytesRead)
    const truncatedAtCap = bytesRead < stat.size
    const completeRaw = truncatedAtCap ? raw.slice(0, raw.lastIndexOf('\n') + 1) : raw
    const normalized = normalizeNewlines(completeRaw)
    if (requireComplete && truncatedAtCap && !boundary.test(normalized)) {
      return { exists: true, header: '', incomplete: true }
    }
    return { exists: true, header: normalized.split(boundary, 1)[0], incomplete: false }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, header: '', incomplete: false }
    throw err
  } finally {
    await handle?.close()
  }
}

async function readSafeFullFile(filePath, boundary, requireComplete = false) {
  let handle
  try {
    handle = await open(filePath, OPEN_NOFOLLOW_FLAGS)
    const stat = await handle.stat()
    if (!stat.isFile()) throw new HttpError(403, 'Invalid flow file')
    const toRead = Math.min(stat.size, MARKDOWN_CAP_BYTES)
    const buf = Buffer.alloc(toRead)
    let offset = 0
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const truncated = stat.size > offset
    const rawBody = buf.toString('utf8', 0, offset)
    const markdown = truncated && rawBody.includes('\n')
      ? rawBody.slice(0, rawBody.lastIndexOf('\n') + 1)
      : rawBody

    const headerLen = Math.min(offset, HEADER_CAP_BYTES)
    const headerRaw = buf.toString('utf8', 0, headerLen)
    const headerTruncated = stat.size > HEADER_CAP_BYTES
    const completeHeaderRaw = headerTruncated
      ? headerRaw.slice(0, headerRaw.lastIndexOf('\n') + 1)
      : headerRaw
    const normalizedHeader = normalizeNewlines(completeHeaderRaw)
    const incomplete = Boolean(requireComplete && headerTruncated && !boundary.test(normalizedHeader))
    const header = incomplete ? '' : normalizedHeader.split(boundary, 1)[0]

    return {
      exists: true,
      header,
      incomplete,
      markdown: normalizeNewlines(markdown),
      truncated
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (err && err.code === 'ENOENT') return { exists: false, header: '', incomplete: false, markdown: '', truncated: false }
    throw new HttpError(403, 'Symlinked or unreadable flow file rejected')
  } finally {
    await handle?.close()
  }
}

export async function commitState(worktreeRealPath, sha, env) {
  if (typeof sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    return 'unverified'
  }
  try {
    const { stdout } = await run(
      'git',
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--revs-only', 'HEAD^{commit}', `${sha}^{commit}`],
      { cwd: worktreeRealPath, env, timeout: 2000 }
    )
    const lines = stdout.trimEnd().split('\n')
    if (lines.length !== 3) return 'unverified'
    const [top, head, verified] = lines
    const topReal = await realpath(top).catch(() => top)
    if (topReal !== worktreeRealPath || verified !== sha) return 'unverified'
    return head === sha ? 'current' : 'outdated'
  } catch {
    return 'unverified'
  }
}

function parsePlanMetadata(headerText) {
  const rawStatus = firstHeaderValue(headerText, 'Status')
  const phase = VALID_PLAN_PHASES.has(rawStatus)
    ? rawStatus
    : headerText
      ? 'unknown'
      : 'no plan'
  const rawTicket = singleHeaderValue(headerText, 'Ticket')
  const ticket = rawTicket && rawTicket.toLowerCase() !== 'none' ? rawTicket : null
  const rawRound = singleHeaderValue(headerText, 'Round')
  const round = rawRound && /^[0-9]+$/.test(rawRound) ? Number.parseInt(rawRound, 10) : null
  const rawBase = singleHeaderValue(headerText, 'Base branch')
  const baseBranch = rawBase ? rawBase.replace(/^refs\/heads\//, '') : null
  const baseSha = singleHeaderValue(headerText, 'Base SHA')
  const rawLastReviewed = singleHeaderValue(headerText, 'Last reviewed SHA')
  const lastReviewedSha = rawLastReviewed && rawLastReviewed.toLowerCase() !== 'none' ? rawLastReviewed : null
  const reviewPath = singleHeaderValue(headerText, 'Review path')
  const dispatch = singleHeaderValue(headerText, 'Dispatch')

  return {
    status: rawStatus || null,
    planStatus: phase,
    ticket,
    rawTicket: rawTicket || null,
    round,
    baseBranch,
    baseSha: baseSha || null,
    lastReviewedSha,
    reviewPath: reviewPath || null,
    dispatch: dispatch || null
  }
}

async function evaluateReviewHeader(worktreeRealPath, headerText, checkChangesSha, env) {
  const verdicts = [...headerText.matchAll(/^Verdict:[ \t]*(.*)$/gm)].map(m => m[1].trim())
  const shas = [...headerText.matchAll(/^Reviewed SHA:[ \t]*(.*)$/gm)].map(m => m[1].trim().toLowerCase())
  const reviewType = singleHeaderValue(headerText, 'Review type')
  const diffBase = singleHeaderValue(headerText, 'Diff base')
  const reviewedSha = shas.length === 1 ? shas[0] : null

  if (verdicts.length === 1 && verdicts[0] === 'CHANGES') {
    const freshness = checkChangesSha && reviewedSha
      ? await commitState(worktreeRealPath, reviewedSha, env)
      : reviewedSha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(reviewedSha)
        ? 'recorded'
        : 'unverified'
    return {
      evidence: 'changes',
      verdict: 'CHANGES',
      rawVerdict: 'CHANGES',
      reviewType: reviewType || null,
      reviewedSha,
      diffBase: diffBase || null,
      freshness
    }
  }

  if (verdicts.length !== 1 || verdicts[0] !== 'PASS') {
    return {
      evidence: 'unverified',
      verdict: 'Unverified',
      rawVerdict: verdicts.length === 1 ? verdicts[0] || null : null,
      reviewType: reviewType || null,
      reviewedSha,
      diffBase: diffBase || null,
      freshness: 'unverified'
    }
  }

  if (shas.length !== 1) {
    return {
      evidence: 'invalid-pass',
      verdict: 'PASS (unverified)',
      rawVerdict: 'PASS',
      reviewType: reviewType || null,
      reviewedSha: null,
      diffBase: diffBase || null,
      freshness: 'unverified'
    }
  }

  const freshness = await commitState(worktreeRealPath, reviewedSha, env)
  if (freshness === 'current') {
    return {
      evidence: 'pass',
      verdict: 'PASS',
      rawVerdict: 'PASS',
      reviewType: reviewType || null,
      reviewedSha,
      diffBase: diffBase || null,
      freshness: 'current'
    }
  }
  if (freshness === 'outdated') {
    return {
      evidence: 'outdated',
      verdict: 'PASS (outdated)',
      rawVerdict: 'PASS',
      reviewType: reviewType || null,
      reviewedSha,
      diffBase: diffBase || null,
      freshness: 'outdated'
    }
  }
  return {
    evidence: 'invalid-pass',
    verdict: 'PASS (unverified)',
    rawVerdict: 'PASS',
    reviewType: reviewType || null,
    reviewedSha,
    diffBase: diffBase || null,
    freshness: 'unverified'
  }
}

async function evaluateTestHeader(worktreeRealPath, headerText, env) {
  const results = [...headerText.matchAll(/^Result:[ \t]*(.*)$/gm)].map(m => m[1].trim())
  const shas = [...headerText.matchAll(/^Tested SHA:[ \t]*(.*)$/gm)].map(m => m[1].trim().toLowerCase())
  const rawResult = results.length === 1 ? results[0] : null
  const testedSha = shas.length === 1 ? shas[0] : null

  if (results.length !== 1 || !['PASS', 'FAIL', 'BLOCKED'].includes(rawResult) || shas.length !== 1) {
    return {
      result: 'unverified',
      rawResult,
      testedSha,
      freshness: 'unverified'
    }
  }

  const freshness = await commitState(worktreeRealPath, testedSha, env)
  if (freshness === 'current') {
    return { result: rawResult, rawResult, testedSha, freshness: 'current' }
  }
  if (freshness === 'outdated') {
    return { result: `${rawResult} (outdated)`, rawResult, testedSha, freshness: 'outdated' }
  }
  return { result: 'unverified', rawResult, testedSha, freshness: 'unverified' }
}

async function listSafeTestImages(flowPath, wtId, apiPrefix) {
  const testDir = join(flowPath, 'test')
  let st
  try {
    st = await lstat(testDir)
  } catch {
    return []
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return []
  let testRootReal
  try {
    testRootReal = await realpath(testDir)
    if (testRootReal !== testDir) return []
  } catch {
    return []
  }

  const images = []
  const maxImages = 200
  const maxDepth = 4

  async function walk(currentDir, relSegments, depth) {
    if (depth > maxDepth || images.length >= maxImages) return
    let entries
    try {
      entries = await readdir(currentDir)
    } catch {
      return
    }
    entries.sort((a, b) => WORKTREE_COLLATOR.compare(a, b))
    for (const entryName of entries) {
      if (images.length >= maxImages) break
      if (entryName.startsWith('.')) continue
      const fullPath = join(currentDir, entryName)
      let entryStat
      try {
        entryStat = await lstat(fullPath)
      } catch {
        continue
      }
      if (entryStat.isSymbolicLink()) continue
      if (entryStat.isDirectory()) {
        await walk(fullPath, [...relSegments, entryName], depth + 1)
      } else if (entryStat.isFile()) {
        const ext = extname(entryName).toLowerCase()
        if (!ALLOWED_IMAGE_TYPES.has(ext)) continue
        try {
          const resolved = await realpath(fullPath)
          if (!resolved.startsWith(testRootReal + sep)) continue
        } catch {
          continue
        }
        const nextSegments = [...relSegments, entryName]
        const relPath = nextSegments.join('/')
        const encodedRel = nextSegments.map(s => encodeURIComponent(s)).join('/')
        images.push({
          relPath,
          name: entryName,
          size: entryStat.size,
          url: `${apiPrefix}/worktrees/${encodeURIComponent(wtId)}/assets/${encodedRel}`
        })
      }
    }
  }

  await walk(testRootReal, [], 0)
  return images
}

function collectFlowReportNames(entries) {
  const numberedReviews = []
  let hasLegacyReview = false
  const testReports = []

  for (const name of entries) {
    if (NUMBERED_REVIEW_RE.test(name)) {
      numberedReviews.push(name)
    } else if (name === 'review.md') {
      hasLegacyReview = true
    } else if (TEST_REPORT_RE.test(name)) {
      testReports.push(name)
    }
  }

  numberedReviews.sort(compareNumberedNamesDesc)
  testReports.sort(compareNumberedNamesDesc)

  const latestReviewName = numberedReviews[0] || (hasLegacyReview ? 'review.md' : null)
  const allReviewNames = [...numberedReviews, ...(hasLegacyReview ? ['review.md'] : [])]
  const latestTestName = testReports[0] || null

  return {
    allReviewNames,
    latestReviewName,
    testReports,
    latestTestName
  }
}

async function parsePorcelainWorktrees(cwd, env, timeout = 5000) {
  const { stdout } = await run('git', ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'], {
    env, timeout,
    maxBuffer: 4 * 1024 * 1024
  })
  const records = []
  for (const block of stdout.split('\0\0')) {
    if (!block) continue
    const fields = block.split('\0').filter(Boolean)
    if (fields.length === 0 || !fields[0].startsWith('worktree ')) continue
    const wtPath = fields[0].slice('worktree '.length)
    let headSha = ''
    let branch = ''
    let detached = false
    let bare = false
    let prunable = false

    for (let i = 1; i < fields.length; i++) {
      const f = fields[i]
      if (f.startsWith('HEAD ')) {
        const raw = f.slice('HEAD '.length).trim().toLowerCase()
        headSha = /^0+$/.test(raw) ? '' : raw
      } else if (f.startsWith('branch ')) {
        branch = f.slice('branch '.length).replace(/^refs\/heads\//, '')
      } else if (f === 'detached') {
        detached = true
      } else if (f === 'bare') {
        bare = true
      } else if (f === 'prunable' || f.startsWith('prunable ')) {
        prunable = true
      }
    }
    if (!bare) {
      records.push({ wtPath, headSha, branch, detached, prunable })
    }
  }
  return records
}

async function inspectSingleWorktree(record, isMainCandidate, repo) {
  let realPath
  let pathExists = true
  try {
    realPath = await verifyWorktree(record.wtPath, repo)
  } catch {
    realPath = resolve(record.wtPath)
    pathExists = false
  }

  const id = worktreeId(realPath)
  const name = basename(realPath) || basename(record.wtPath)
  const isMain = Boolean(isMainCandidate || realPath === repo.root)

  let branch = record.branch
  let detached = record.detached
  if (pathExists && !branch && !detached) {
    try {
      const ref = await run('git', ['-C', realPath, 'symbolic-ref', '--quiet', 'HEAD'], { env: repo.env, timeout: 2000 })
      branch = ref.stdout.trimEnd().replace(/^refs\/heads\//, '')
    } catch {
      detached = true
    }
  }

  const headSha = record.headSha
  const headShort = headSha ? headSha.slice(0, 7) : ''

  if (!pathExists) {
    const phase = 'unavailable'
    return {
      id,
      name,
      path: realPath,
      isMain,
      branch: branch || null,
      detached,
      headSha: headSha || null,
      headShort: headShort || null,
      hasFlow: false,
      phase,
      phaseLabel: PHASE_LABELS[phase],
      planStatus: null,
      round: null,
      ticket: null,
      baseBranch: null,
      reviewVerdict: null,
      reviewCount: 0,
      testerResult: null,
      testReportCount: 0,
      screenshotCount: 0,
      needsAttention: true
    }
  }

  const flowCheck = await inspectFlowDir(realPath)
  if (flowCheck.state === 'absent') {
    const phase = 'no plan'
    return {
      id,
      name,
      path: realPath,
      isMain,
      branch: branch || null,
      detached,
      headSha: headSha || null,
      headShort: headShort || null,
      hasFlow: false,
      phase,
      phaseLabel: PHASE_LABELS[phase],
      planStatus: 'no plan',
      round: null,
      ticket: null,
      baseBranch: null,
      reviewVerdict: null,
      reviewCount: 0,
      testerResult: null,
      testReportCount: 0,
      screenshotCount: 0,
      needsAttention: false
    }
  }

  if (flowCheck.state === 'invalid') {
    const phase = 'unavailable'
    return {
      id,
      name,
      path: realPath,
      isMain,
      branch: branch || null,
      detached,
      headSha: headSha || null,
      headShort: headShort || null,
      hasFlow: false,
      phase,
      phaseLabel: PHASE_LABELS[phase],
      planStatus: null,
      round: null,
      ticket: null,
      baseBranch: null,
      reviewVerdict: null,
      reviewCount: 0,
      testerResult: null,
      testReportCount: 0,
      screenshotCount: 0,
      needsAttention: true
    }
  }

  const flowPath = flowCheck.flowPath
  let entries = []
  try {
    entries = await readdir(flowPath)
  } catch {
    const phase = 'unavailable'
    return {
      id,
      name,
      path: realPath,
      isMain,
      branch: branch || null,
      detached,
      headSha: headSha || null,
      headShort: headShort || null,
      hasFlow: true,
      phase,
      phaseLabel: PHASE_LABELS[phase],
      planStatus: null,
      round: null,
      ticket: null,
      baseBranch: null,
      reviewVerdict: null,
      reviewCount: 0,
      testerResult: null,
      testReportCount: 0,
      screenshotCount: 0,
      needsAttention: true
    }
  }

  const { allReviewNames, latestReviewName, testReports, latestTestName } = collectFlowReportNames(entries)

  let planMeta = {
    status: null,
    planStatus: 'no plan',
    ticket: null,
    round: null,
    baseBranch: null
  }
  let planUnavailable = false
  try {
    const planHdr = await readSafeHeader(join(flowPath, 'plan.md'), PLAN_BOUNDARY, false)
    if (planHdr.exists) {
      planMeta = parsePlanMetadata(planHdr.header)
    }
  } catch {
    planUnavailable = true
  }

  let latestReview = null
  if (latestReviewName) {
    try {
      const revHdr = await readSafeHeader(join(flowPath, latestReviewName), REVIEW_BOUNDARY, false)
      if (revHdr.exists) {
        latestReview = await evaluateReviewHeader(realPath, revHdr.header, false, repo.env)
      }
    } catch {
      latestReview = {
        evidence: 'unverified',
        verdict: 'Unverified'
      }
    }
  }

  let phase
  if (planUnavailable) {
    phase = 'unavailable'
  } else if (planMeta.planStatus === 'review-pass') {
    if (latestReview?.evidence === 'pass') phase = 'review-pass'
    else if (latestReview?.evidence === 'outdated') phase = 'review-outdated'
    else phase = 'review-unverified'
  } else {
    phase = planMeta.planStatus
  }

  let testerStatus = null
  if (latestTestName) {
    try {
      const testHdr = await readSafeHeader(join(flowPath, latestTestName), TEST_BOUNDARY, true)
      if (testHdr.exists && !testHdr.incomplete) {
        const evaluated = await evaluateTestHeader(realPath, testHdr.header, repo.env)
        testerStatus = evaluated.result
      } else {
        testerStatus = 'unverified'
      }
    } catch {
      testerStatus = 'unverified'
    }
  }

  const images = await listSafeTestImages(flowPath, id, '')
  const reviewVerdict = latestReview ? latestReview.verdict : null

  return {
    id,
    name,
    path: realPath,
    isMain,
    branch: branch || null,
    detached,
    headSha: headSha || null,
    headShort: headShort || null,
    hasFlow: true,
    phase,
    phaseLabel: PHASE_LABELS[phase] || PHASE_LABELS.unknown,
    planStatus: planUnavailable ? 'unavailable' : planMeta.planStatus,
    round: planMeta.round,
    ticket: planMeta.ticket,
    baseBranch: planMeta.baseBranch,
    reviewVerdict,
    reviewCount: allReviewNames.length,
    testerResult: testerStatus,
    testReportCount: testReports.length,
    screenshotCount: images.length,
    needsAttention: isNeedsAttention(phase, testerStatus)
  }
}

async function verifyWorktree(path, repo) {
  try {
    const real = await realpath(path)
    if (real === path) {
      const checkout = await checkoutIdentity(real, repo.env)
      if (checkout.root === real && checkout.commonDir === repo.commonDir) return real
    }
  } catch {
    // A stale record cannot be used to read or write a different checkout.
  }
  throw new HttpError(409, 'Worktree no longer belongs to this repository')
}

async function repositoryWorktrees(repo) {
  const records = await parsePorcelainWorktrees(repo.root, repo.env)
  if (records[0]?.wtPath === repo.commonDir && repo.root !== repo.commonDir) {
    // With a separate Git directory, porcelain reports the metadata path for the main checkout.
    if (records.some(record => record.wtPath === repo.root)) records.shift()
    else records[0].wtPath = repo.root
  }
  return records
}

export async function listWorktrees(repo) {
  const records = await repositoryWorktrees(repo)
  const worktrees = await Promise.all(
    records.map((rec, index) => inspectSingleWorktree(rec, index === 0, repo))
  )
  worktrees.sort((a, b) => WORKTREE_COLLATOR.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return {
    repo: { name: repo.name, root: repo.root },
    generatedAt: new Date().toISOString(),
    worktrees
  }
}

export async function resolveWorktreeById(repo, targetId) {
  if (typeof targetId !== 'string' || !/^[a-f0-9]{12}$/.test(targetId)) {
    throw new HttpError(404, 'Unknown worktree ID')
  }
  const records = await repositoryWorktrees(repo)
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    let realPath
    let exists = true
    try {
      realPath = await realpath(rec.wtPath)
    } catch {
      realPath = resolve(rec.wtPath)
      exists = false
    }
    if (worktreeId(realPath) === targetId) {
      if (!exists) throw new HttpError(404, 'Worktree directory is unavailable')
      const path = await verifyWorktree(rec.wtPath, repo)
      return { id: targetId, path, record: rec }
    }
  }
  throw new HttpError(404, 'Unknown worktree ID')
}

export async function readWorktreePlan(worktreeRealPath) {
  const flowCheck = await inspectFlowDir(worktreeRealPath)
  if (flowCheck.state === 'absent') {
    return { exists: false, invalid: false, metadata: null, markdown: '', truncated: false }
  }
  if (flowCheck.state === 'invalid') {
    return {
      exists: false,
      invalid: true,
      error: 'Symlinked or invalid .flow directory rejected',
      metadata: null,
      markdown: '',
      truncated: false
    }
  }
  try {
    const file = await readSafeFullFile(join(flowCheck.flowPath, 'plan.md'), PLAN_BOUNDARY, false)
    if (!file.exists) {
      return { exists: false, invalid: false, metadata: null, markdown: '', truncated: false }
    }
    const meta = parsePlanMetadata(file.header)
    return {
      exists: true,
      invalid: false,
      metadata: {
        status: meta.status,
        planStatus: meta.planStatus,
        ticket: meta.ticket,
        round: meta.round,
        baseBranch: meta.baseBranch,
        baseSha: meta.baseSha,
        lastReviewedSha: meta.lastReviewedSha,
        reviewPath: meta.reviewPath
      },
      markdown: file.markdown,
      truncated: file.truncated
    }
  } catch (err) {
    if (err instanceof HttpError && err.status === 403) {
      return {
        exists: false,
        invalid: true,
        error: err.message,
        metadata: null,
        markdown: '',
        truncated: false
      }
    }
    throw err
  }
}

export async function listWorktreeReviews(worktreeRealPath, env) {
  const flowCheck = await inspectFlowDir(worktreeRealPath)
  if (flowCheck.state !== 'valid') {
    return { rounds: [], latest: null }
  }
  let entries = []
  try {
    entries = await readdir(flowCheck.flowPath)
  } catch {
    return { rounds: [], latest: null }
  }

  const { allReviewNames, latestReviewName } = collectFlowReportNames(entries)
  const rounds = []
  for (const name of allReviewNames) {
    const match = NUMBERED_REVIEW_RE.exec(name)
    const round = match ? Number.parseInt(match[1], 10) : 0
    const isLatest = name === latestReviewName
    try {
      const hdr = await readSafeHeader(join(flowCheck.flowPath, name), REVIEW_BOUNDARY, false)
      const evaluated = hdr.exists
        ? await evaluateReviewHeader(worktreeRealPath, hdr.header, true, env)
        : { verdict: 'Unverified', reviewType: null, reviewedSha: null, freshness: 'unverified' }
      rounds.push({
        name,
        round,
        reviewType: evaluated.reviewType,
        verdict: evaluated.verdict,
        reviewedSha: evaluated.reviewedSha,
        freshness: evaluated.freshness,
        isLatest
      })
    } catch {
      rounds.push({
        name,
        round,
        reviewType: null,
        verdict: 'Unverified',
        reviewedSha: null,
        freshness: 'unverified',
        isLatest,
        invalid: true
      })
    }
  }

  return { rounds, latest: latestReviewName }
}

export async function readWorktreeReview(worktreeRealPath, name, env) {
  if (typeof name !== 'string' || !REVIEW_FILE_RE.test(name)) {
    throw new HttpError(400, 'Invalid review report filename')
  }
  const flowCheck = await inspectFlowDir(worktreeRealPath)
  if (flowCheck.state === 'invalid') throw new HttpError(403, 'Symlinked or invalid .flow directory')
  if (flowCheck.state === 'absent') throw new HttpError(404, 'Review report not found')

  const entries = await readdir(flowCheck.flowPath).catch(() => [])
  const { latestReviewName } = collectFlowReportNames(entries)

  const file = await readSafeFullFile(join(flowCheck.flowPath, name), REVIEW_BOUNDARY, false)
  if (!file.exists) throw new HttpError(404, 'Review report not found')

  const evaluated = await evaluateReviewHeader(worktreeRealPath, file.header, true, env)
  const match = NUMBERED_REVIEW_RE.exec(name)
  return {
    name,
    round: match ? Number.parseInt(match[1], 10) : 0,
    reviewType: evaluated.reviewType,
    verdict: evaluated.verdict,
    rawVerdict: evaluated.rawVerdict,
    reviewedSha: evaluated.reviewedSha,
    diffBase: evaluated.diffBase,
    freshness: evaluated.freshness,
    isLatest: name === latestReviewName,
    markdown: file.markdown,
    truncated: file.truncated
  }
}

export async function listWorktreeTests(worktreeRealPath, wtId, apiPrefix, env) {
  const flowCheck = await inspectFlowDir(worktreeRealPath)
  if (flowCheck.state !== 'valid') {
    return { reports: [], latest: null, images: [] }
  }
  let entries = []
  try {
    entries = await readdir(flowCheck.flowPath)
  } catch {
    return { reports: [], latest: null, images: [] }
  }

  const { testReports, latestTestName } = collectFlowReportNames(entries)
  const reports = []
  for (const name of testReports) {
    const match = TEST_REPORT_RE.exec(name)
    const number = match ? Number.parseInt(match[1], 10) : 0
    const isLatest = name === latestTestName
    try {
      const hdr = await readSafeHeader(join(flowCheck.flowPath, name), TEST_BOUNDARY, true)
      const evaluated = hdr.exists && !hdr.incomplete
        ? await evaluateTestHeader(worktreeRealPath, hdr.header, env)
        : { result: 'unverified', testedSha: null, freshness: 'unverified' }
      reports.push({
        name,
        number,
        result: evaluated.result,
        testedSha: evaluated.testedSha,
        freshness: evaluated.freshness,
        isLatest
      })
    } catch {
      reports.push({
        name,
        number,
        result: 'unverified',
        testedSha: null,
        freshness: 'unverified',
        isLatest,
        invalid: true
      })
    }
  }

  const images = await listSafeTestImages(flowCheck.flowPath, wtId, apiPrefix)
  return { reports, latest: latestTestName, images }
}

export async function readWorktreeTestReport(worktreeRealPath, name, env) {
  if (typeof name !== 'string' || !TEST_REPORT_RE.test(name)) {
    throw new HttpError(400, 'Invalid test report filename')
  }
  const flowCheck = await inspectFlowDir(worktreeRealPath)
  if (flowCheck.state === 'invalid') throw new HttpError(403, 'Symlinked or invalid .flow directory')
  if (flowCheck.state === 'absent') throw new HttpError(404, 'Test report not found')

  const entries = await readdir(flowCheck.flowPath).catch(() => [])
  const { latestTestName } = collectFlowReportNames(entries)

  const file = await readSafeFullFile(join(flowCheck.flowPath, name), TEST_BOUNDARY, true)
  if (!file.exists) throw new HttpError(404, 'Test report not found')

  const evaluated = file.incomplete
    ? { result: 'unverified', rawResult: null, testedSha: null, freshness: 'unverified' }
    : await evaluateTestHeader(worktreeRealPath, file.header, env)

  const match = TEST_REPORT_RE.exec(name)
  return {
    name,
    number: match ? Number.parseInt(match[1], 10) : 0,
    result: evaluated.result,
    rawResult: evaluated.rawResult,
    testedSha: evaluated.testedSha,
    freshness: evaluated.freshness,
    isLatest: name === latestTestName,
    markdown: file.markdown,
    truncated: file.truncated
  }
}

export async function openWorktreeTestAsset(worktreeRealPath, rawSubpath) {
  if (typeof rawSubpath !== 'string' || rawSubpath.length === 0) {
    throw new HttpError(400, 'Missing asset path')
  }
  if (rawSubpath.startsWith('/') || rawSubpath.includes('\\') || rawSubpath.includes('\0')) {
    throw new HttpError(400, 'Invalid asset path')
  }

  const rawSegments = rawSubpath.split('/')
  const decodedSegments = []
  for (const rawSeg of rawSegments) {
    if (!rawSeg) throw new HttpError(400, 'Empty path segment')
    if (rawSeg === '.' || rawSeg === '..') throw new HttpError(403, 'Path traversal rejected')
    let decoded
    try {
      decoded = decodeURIComponent(rawSeg)
    } catch {
      throw new HttpError(400, 'Malformed URI encoding')
    }
    if (!decoded || decoded.includes('\0') || decoded.includes('\\')) {
      throw new HttpError(400, 'Invalid asset path segment')
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/')) {
      throw new HttpError(403, 'Path traversal rejected')
    }
    decodedSegments.push(decoded)
  }

  const leafName = decodedSegments[decodedSegments.length - 1]
  const ext = extname(leafName).toLowerCase()
  const contentType = ALLOWED_IMAGE_TYPES.get(ext)
  if (!contentType) {
    throw new HttpError(415, 'Unsupported asset media type')
  }

  const flowCheck = await inspectFlowDir(worktreeRealPath)
  if (flowCheck.state === 'invalid') throw new HttpError(403, 'Symlinked or invalid .flow directory')
  if (flowCheck.state === 'absent') throw new HttpError(404, 'Asset directory not found')

  const testDir = join(flowCheck.flowPath, 'test')
  let testStat
  try {
    testStat = await lstat(testDir)
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new HttpError(404, 'Asset directory not found')
    throw new HttpError(403, 'Unable to inspect .flow/test')
  }
  if (testStat.isSymbolicLink() || !testStat.isDirectory()) {
    throw new HttpError(403, 'Symlinked or non-directory .flow/test rejected')
  }

  let testRootReal
  try {
    testRootReal = await realpath(testDir)
  } catch {
    throw new HttpError(403, 'Unable to resolve .flow/test')
  }
  if (testRootReal !== testDir) {
    throw new HttpError(403, 'Symlinked .flow/test rejected')
  }

  let current = testRootReal
  for (let i = 0; i < decodedSegments.length; i++) {
    current = join(current, decodedSegments[i])
    let st
    try {
      st = await lstat(current)
    } catch (err) {
      if (err && err.code === 'ENOENT') throw new HttpError(404, 'Asset not found')
      throw new HttpError(403, 'Asset inaccessible')
    }
    if (st.isSymbolicLink()) {
      throw new HttpError(403, 'Symlink inside .flow/test rejected')
    }
    const isLeaf = i === decodedSegments.length - 1
    if (!isLeaf && !st.isDirectory()) {
      throw new HttpError(404, 'Asset not found')
    }
    if (isLeaf && !st.isFile()) {
      throw new HttpError(403, 'Asset must be a regular file')
    }
  }

  let candidateReal
  try {
    candidateReal = await realpath(current)
  } catch {
    throw new HttpError(403, 'Unable to resolve asset path')
  }
  if (!candidateReal.startsWith(testRootReal + sep)) {
    throw new HttpError(403, 'Asset escapes .flow/test boundary')
  }

  const handle = await open(candidateReal, OPEN_NOFOLLOW_FLAGS).catch(err => {
    if (err && err.code === 'ENOENT') throw new HttpError(404, 'Asset not found')
    throw new HttpError(403, 'Symlinked or unreadable asset rejected')
  })

  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      await handle.close()
      throw new HttpError(403, 'Asset must be a regular file')
    }
    return { handle, size: stat.size, contentType }
  } catch (err) {
    await handle.close().catch(() => {})
    throw err
  }
}
