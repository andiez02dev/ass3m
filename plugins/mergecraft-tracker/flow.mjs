import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { paneRole } from './agents.mjs'

const run = promisify(execFile)
const phases = new Set(['planned', 'building', 'built', 'review-pass', 'changes'])

export async function safeFlowFile(root, name, { reportErrors = false } = {}) {
  if (typeof name !== 'string' || name !== basename(name) || /[\\\x00-\x1f\x7f]/.test(name)) return null
  const flow = join(root, '.flow')
  const file = join(flow, name)
  try {
    if (!(await lstat(flow)).isDirectory()) return null
    const stat = await lstat(file)
    return stat.isFile() && stat.nlink === 1 && await realpath(file) === file ? file : null
  } catch (error) {
    if (reportErrors && error.code !== 'ENOENT') throw error
    return null
  }
}

export async function planBody(root) {
  const file = await safeFlowFile(root, 'plan.md')
  if (!file) return ''
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const [opened, current] = await Promise.all([handle.stat(), lstat(file)])
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== current.ino || opened.dev !== current.dev ||
        !await safeFlowFile(root, 'plan.md')) return ''
    const bytes = Buffer.alloc(512 * 1024)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    return bytes.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    await handle?.close()
  }
}

export async function flowFiles(root) {
  const flow = join(root, '.flow')
  if (!await lstat(flow).then(stat => stat.isDirectory(), () => false) ||
      await realpath(flow).catch(() => null) !== flow) return []
  const names = await readdir(flow).catch(() => [])
  const files = []
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const file = await safeFlowFile(root, name)
    const stat = file && await lstat(file).catch(() => null)
    if (stat?.isFile() && stat.nlink === 1) files.push({ name, at: stat.mtimeMs })
  }
  return files
}

export function planFacts(text) {
  const field = name => new RegExp('^' + name + ':[ \\t]*(.*)$', 'm').exec(text)?.[1].trim() || null
  const next = field('Next')
  const ticket = field('Ticket')
  return {
    title: /^# (.+)$/m.exec(text)?.[1].trim() || null,
    next,
    owner: next?.split(' — ', 1)[0] === 'Owner',
    ticket: ticket?.toLowerCase() === 'none' || ticket === '<uppercase key or none>' ? null : ticket,
    baseBranch: field('Base branch'),
    baseSha: field('Base SHA'),
    round: field('Round'),
    dispatch: field('Dispatch'),
    lastReviewedSha: field('Last reviewed SHA')
  }
}

async function header(file, boundary = /^## /m, requireComplete = false, evidence) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Invalid flow file')
    const bytes = Buffer.alloc(16384)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const text = bytes.toString('utf8', 0, bytesRead)
    const complete = bytesRead < stat.size ? text.slice(0, text.lastIndexOf('\n') + 1) : text
    if (evidence) {
      evidence.complete = bytesRead === stat.size || boundary.test(text)
      if (stat.nlink !== 1) evidence.safe = false
    }
    if (requireComplete && bytesRead < stat.size && !boundary.test(complete)) return ''
    return complete.split(boundary, 1)[0]
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  } finally {
    await handle?.close()
  }
}

export function ticketKey(value) {
  const key = value?.trim().toUpperCase()
  return /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(key) ? key : null
}

export function planBinding({ safe, complete, branchLines, ticketLines }, checkout) {
  if (!safe) return { state: 'unsafe', branchState: null, ticketState: null, ticket: null,
    planBranch: null, reason: 'Plan file unsafe' }
  const planBranch = branchLines.length === 1 ? branchLines[0].trim() : null
  let branchState
  if (!complete) branchState = 'truncated'
  else if (!branchLines.length) branchState = 'absent'
  else if (!planBranch) branchState = 'ambiguous'
  else if (checkout.branch && planBranch === 'refs/heads/' + checkout.branch) branchState = 'full'
  else if (!planBranch.startsWith('refs/heads/') && planBranch === checkout.branch) branchState = 'short'
  else branchState = 'other'
  const raw = ticketLines.length === 1 ? ticketLines[0].trim() : null
  const key = ticketKey(raw)
  let ticketState
  if (ticketLines.length > 1) ticketState = 'ambiguous'
  else if (raw === null || raw.toLowerCase() === 'none' || raw === '<uppercase key or none>') ticketState = 'none'
  else ticketState = key ? 'valid' : 'invalid'
  const warning = { truncated: 'Plan header incomplete', ambiguous: 'Plan headers ambiguous',
    other: 'Plan for ' + planBranch }[branchState] ?? (ticketState === 'ambiguous' ? 'Ticket headers ambiguous' : null)
  const reason = warning ?? (ticketState === 'invalid' ? 'Ticket not recognized' :
    { short: 'short ref', absent: 'Branch: not recorded in plan' }[branchState] ?? null)
  return { state: warning ? 'held' : 'active', branchState, ticketState, ticket: warning ? null : key,
    planBranch, planTicket: key ?? (ticketState === 'invalid' ? raw : null), reason }
}

export async function progress(path, selected) {
  const flow = join(path, '.flow')
  try {
    if (!(await lstat(flow)).isDirectory()) return null
    const file = await safeFlowFile(path, 'plan.md', { reportErrors: true })
    const evidence = { safe: Boolean(file), complete: false, branchLines: [], ticketLines: [] }
    if (!file) {
      const stat = await lstat(join(flow, 'plan.md')).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (stat?.isDirectory()) return { phase: 'unavailable' }
    }
    const plan = file ? await header(file, /^## /m, false, evidence) : ''
    evidence.branchLines = [...plan.matchAll(/^Branch:(.*)$/gm)].map(match => match[1])
    evidence.ticketLines = [...plan.matchAll(/^Ticket:(.*)$/gm)].map(match => match[1])
    const phase = /^Status:[ \t]*(.*)$/m.exec(plan)?.[1].trim()
    const baseHeaders = selected ? [...plan.matchAll(/^Base branch:[ \t]*(.*)$/gm)] : []
    const base = baseHeaders.length === 1 ? baseHeaders[0][1].trim().replace(/^refs\/heads\//, '') : ''
    return { header: plan, phase: phases.has(phase) ? phase : plan ? 'unknown' : 'no plan', base, facts: planFacts(plan), evidence }
  } catch {
    return { phase: 'unavailable' }
  }
}

async function flowNames(root) {
  const flow = join(root, '.flow')
  if (await realpath(flow) !== flow) throw new Error('Invalid flow directory')
  return readdir(flow)
}

function numberedReports(names, pattern) {
  return names.filter(name => pattern.test(name)).sort((a, b) => b.length - a.length || b.localeCompare(a))
}

const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export async function gitFacts(root, base) {
  const git = args => run('git', args, { cwd: root, timeout: 2000, maxBuffer: 512 * 1024 })
    .then(({ stdout }) => stdout, () => null)
  const range = fullSha.test(base) ? base + '..HEAD' : null
  const [head, status, upstream, count, log] = await Promise.all([
    git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir',
      '--revs-only', 'HEAD^{commit}', '--symbolic-full-name', 'HEAD']),
    git(['status', '--porcelain=v1', '--untracked-files=no']),
    git(['rev-parse', '--verify', '@{upstream}']),
    range && git(['rev-list', '--count', range, '--']),
    range && git(['log', '-30', '-z', '--format=%H%x00%ct%x00%s', range, '--'])
  ])
  const fields = log?.split('\0') ?? []
  const commits = []
  for (let i = 0; i + 2 < fields.length; i += 3) {
    commits.push({ sha: fields[i], at: Number(fields[i + 1]) * 1000, subject: fields[i + 2] })
  }
  const [top, dir, common, sha, ref] = head?.trimEnd().split('\n') ?? []
  const branch = ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ''
  return { head: fullSha.test(sha) ? sha : null, top, dir, common, branch, dirty: status === null ? null : Boolean(status),
    upstream: upstream?.trim() ?? null, commitCount: count === null ? null : Number(count), commits }
}

async function commitState(root, sha, reportHeads) {
  if (!fullSha.test(sha)) return 'unverified'
  // A commit or amend can move a branch without changing its symbolic HEAD file.
  const { stdout } = await run('git', ['rev-parse', '--show-toplevel', '--revs-only',
    'HEAD^{commit}', sha + '^{commit}'], { cwd: root, timeout: 2000 })
  const [top, head, verified] = stdout.trimEnd().split('\n')
  if (top !== root || verified !== sha) return 'unverified'
  reportHeads?.add(head)
  return head === sha ? 'current' : 'outdated'
}

export async function latestReview(root, reportHeads) {
  const missing = { type: null, verdict: null, sha: null, state: 'missing', reason: 'No review report found.', file: null }
  let file = null
  try {
    const reports = numberedReports(await flowNames(root), /^review-r[1-9][0-9]*\.md$/)
    file = reports[0] ?? 'review.md'
    const latest = join(root, '.flow', file)
    const review = await header(latest, /^ {0,3}##(?:[ \t]|$)|^Blocking findings:[ \t]*\r?$/m)
    const verdicts = [...review.matchAll(/^Verdict:[ \t]*(.*)$/gm)]
    const shas = [...review.matchAll(/^Reviewed SHA:[ \t]*(.*)$/gm)]
    const types = [...review.matchAll(/^Review type:[ \t]*(.*)$/gm)]
    const candidate = types.length === 1 ? types[0][1].trim() : null
    const type = candidate === 'Lead' || candidate === 'Reviewer' ? candidate : null
    const sha = shas.length === 1 ? shas[0][1].trim().toLowerCase() || null : null
    const verdict = verdicts.length === 1 ? verdicts[0][1].trim() || null : null
    if (!review && !(await lstat(latest).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    }))) return missing
    let state = 'unverified'
    let reason = null
    if (verdict !== 'PASS') reason = 'The report needs exactly one Verdict: PASS.'
    else if (!sha) reason = 'The report needs exactly one Reviewed SHA.'
    else if (!fullSha.test(sha)) reason = 'The Reviewed SHA is not a full commit SHA.'
    else {
      state = await commitState(root, sha, reportHeads).catch(() => 'unverified')
      if (state === 'unverified') reason = 'The reviewed commit could not be found in this checkout.'
    }
    return { type, verdict, sha, state, reason, file }
  } catch (error) {
    if (error.code === 'ENOENT') return missing
    return { type: null, verdict: null, sha: null, state: 'unverified', reason: 'The review report could not be read.', file }
  }
}

export async function reviewPhase(root, review) {
  const state = (review === undefined ? await latestReview(root) : review)?.state
  if (state === 'current') return 'review-pass'
  return state === 'outdated' ? 'review-outdated' : 'review-unverified'
}

async function testerHeader(root, name) {
  const file = await safeFlowFile(root, name)
  return file ? header(file, /^ {0,3}##(?:[ \t]|$)/m, true).catch(() => '') : ''
}

function field(text, pattern) {
  const matches = [...text.matchAll(pattern)]
  return matches.length === 1 ? matches[0][1].trim() : null
}

const tokenEnd = /^(?:$|[.:](?=$|\s)|[^A-Za-z0-9_./:\\-])/

function matchesHead(candidate, head) {
  const sha = candidate?.toLowerCase()
  return Boolean(sha && /^[a-f0-9]{7,64}$/.test(sha) && sha.length <= head.length && head.startsWith(sha))
}

function leadingBacktick(value) {
  const match = value?.startsWith('`') ? /^`([^`\r\n]+)`([\s\S]*)/.exec(value) : null
  return match && tokenEnd.test(match[2]) ? match[1] : null
}

function leadingSha(value) {
  if (!value) return null
  if (value.startsWith('`')) return leadingBacktick(value)
  const match = /^([a-f0-9]{7,64})([\s\S]*)/i.exec(value)
  return match && tokenEnd.test(match[2]) ? match[1] : null
}

function leadingPreviousReport(value, root, reports) {
  if (!value) return -1
  if (value.startsWith('`')) {
    const token = leadingBacktick(value)
    if (!token) return -1
    return token.toLowerCase() === 'none' ? reports.length :
      reports.findIndex(report => [report, '.flow/' + report, join(root, '.flow', report)].includes(token))
  }
  const none = /^none([\s\S]*)/i.exec(value)
  if (none && tokenEnd.test(none[1])) return reports.length
  return reports.findIndex(report => [report, '.flow/' + report, join(root, '.flow', report)].some(target =>
    value.startsWith(target) && tokenEnd.test(value.slice(target.length))))
}

async function testReport(root, name) {
  const report = await testerHeader(root, name)
  const sha = field(report, /^Tested SHA:[ \t]*(.*)$/gm)?.toLowerCase()
  const result = field(report, /^Result:[ \t]*(.*)$/gm)
  return fullSha.test(sha) && ['PASS', 'FAIL', 'BLOCKED'].includes(result) ? { sha, result } : null
}

export async function testerEvidence(root, { phase, review, next }, reportHeads) {
  const names = await flowNames(root).catch(() => null)
  if (!names) return { tester: 'unverified' }
  const reports = numberedReports(names, /^test-report-[1-9][0-9]*\.md$/)
  const latest = reports.length ? await testReport(root, reports[0]) : null
  const evidence = {}
  let head = review?.state === 'current' ? review.sha : null
  if (reports.length) {
    const state = latest && await commitState(root, latest.sha, reportHeads).catch(() => 'unverified')
    if (state === 'current') head = latest.sha
    evidence.tester = state === 'current' ? latest.result :
      state === 'outdated' ? latest.result + ' (outdated)' : 'unverified'
  }
  if (phase !== 'built' && phase !== 'review-pass') return evidence
  const requests = names.filter(name => name.endsWith('.md') &&
    !/^(?:plan(?:-check)?|pr|review(?:-r\d+)?|test-report-\d+)\.md$/.test(name))
  const qa = next?.split(/;(?=\s*[^;—]+ — )/).map(entry => entry.trim()).find(entry => entry.startsWith('QA Tester — '))
  if (!qa && !requests.length) return evidence
  if (!head) {
    head = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, timeout: 2000 })
      .then(({ stdout }) => stdout.trim(), () => null)
    if (!fullSha.test(head)) return evidence
    reportHeads?.add(head)
  }

  // A report for another commit or a partial write cannot close this request.
  let current = 0
  while (current < reports.length) {
    const report = current === 0 ? latest : await testReport(root, reports[current])
    if (report?.sha === head) break
    current++
  }
  const expected = qa && [...qa.matchAll(/(?:^|[\s;(])(?:`(?:\.flow\/)?(test-report-[1-9][0-9]*\.md)`|(?:\.flow\/)?(test-report-[1-9][0-9]*\.md))/g)]
    .find(m => tokenEnd.test(qa.slice(m.index + m[0].length)))?.slice(1).find(Boolean)
  const qaMatchesHead = expected && [...qa.matchAll(/(?:^|[\s(,;])(?:`([a-f0-9]{7,64})`|([a-f0-9]{7,64}))/gi)]
    .some(m => tokenEnd.test(qa.slice(m.index + m[0].length)) && matchesHead(m[1] ?? m[2], head))
  if (qaMatchesHead && reports.indexOf(expected) < current) {
    evidence.testerPending = true
  }
  if (!evidence.testerPending) {
    for (const name of requests) {
      const request = await testerHeader(root, name)
      const role = paneRole(null, null, request.split(/\r?\n/, 1)[0])
      if (role !== 'tester' && !/^tester-request(?:-[a-z0-9]+)?\.md$/.test(name)) continue
      if (!matchesHead(leadingSha(field(request, /^SHA:[ \t]*(.*)$/gm)), head)) continue
      const previous = leadingPreviousReport(field(request, /^Previous report:[ \t]*(.*)$/gm), root, reports)
      if (previous >= 0 && previous <= current) {
        evidence.testerPending = true
        break
      }
    }
  }
  return evidence
}
