import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { requireReady, deleteRoleConfig, resolveWorktreeConfig, verifyConfigTarget, writeRoleConfig } from './config.mjs'
import { deleteMergedLocalBranch, inspectDoctor } from './doctor.mjs'
import {
  HttpError,
  listWorktreeReviews,
  listWorktreeTests,
  listWorktrees,
  openWorktreeTestAsset,
  readWorktreePlan,
  readWorktreeReview,
  readWorktreeTestReport,
  resolveWorktreeById
} from './flow.mjs'
import { listGuides, readGuide } from './guides.mjs'
import { createFlowWatcher } from './watcher.mjs'
import { createRepoInventory } from './repos.mjs'

const UI_DIR = dirname(fileURLToPath(import.meta.url))
const STATIC_DIR = join(UI_DIR, 'static')

export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

const STATIC_ROUTES = new Map([
  ['/', { file: join(STATIC_DIR, 'index.html'), type: 'text/html; charset=utf-8', injectCsrf: true }],
  ['/static/ass3m-logo.svg', { file: join(STATIC_DIR, 'ass3m-logo.svg'), type: 'image/svg+xml' }],
  ['/static/styles.css', { file: join(STATIC_DIR, 'styles.css'), type: 'text/css; charset=utf-8' }],
  ['/static/app.js', { file: join(STATIC_DIR, 'app.js'), type: 'text/javascript; charset=utf-8' }],
  ['/static/markdown.js', { file: join(STATIC_DIR, 'markdown.js'), type: 'text/javascript; charset=utf-8' }]
])

const MAX_SSE_CLIENTS = 32
const SSE_HEARTBEAT_MS = 25000
const MAX_JSON_BODY_BYTES = 65536
const UPDATE_FIELDS = ['role', 'agent', 'model', 'effort']
const CONFIG_PUT_FIELDS = ['scope', 'worktreeId', 'updates', ...UPDATE_FIELDS]
const MODELS_CONF_PUT_FIELDS = [...CONFIG_PUT_FIELDS, 'expectedModelsConfPath']
const CONFIG_DELETE_FIELDS = ['scope', 'worktreeId', 'role', 'roles']
const BRANCH_DELETE_FIELDS = ['branch', 'headSha', 'confirmed']

function requireBodyFields(body, fields) {
  if (Object.keys(body).some(key => !fields.includes(key))) {
    throw new HttpError(400, 'Unexpected request body field')
  }
}

function applySecurityHeaders(res, isDynamic = false) {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cache-Control', isDynamic ? 'no-store' : 'no-cache')
}

function sendJson(req, res, status, payload) {
  applySecurityHeaders(res, true)
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(body.length))
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(body)
}

function sendTextError(req, res, status, message, extraHeaders = {}) {
  const isApi = (req.url || '').startsWith('/api/')
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v)
  }
  if (isApi) {
    sendJson(req, res, status, { error: message })
    return
  }
  applySecurityHeaders(res, false)
  const body = Buffer.from(message + '\n', 'utf8')
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('Content-Length', String(body.length))
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(body)
}

function isAllowedHost(hostHeader, boundPort) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false
  return hostHeader === `127.0.0.1:${boundPort}` || hostHeader === `localhost:${boundPort}`
}

function isExactAllowedOrigin(originHeader, boundPort) {
  if (typeof originHeader !== 'string' || !originHeader) return false
  return originHeader === `http://127.0.0.1:${boundPort}` || originHeader === `http://localhost:${boundPort}`
}

function isAllowedOriginWhenPresent(originHeader, boundPort) {
  if (originHeader === undefined) return true
  return isExactAllowedOrigin(originHeader, boundPort)
}

function verifyCsrfToken(headerVal, expectedTokenBuf) {
  if (typeof headerVal !== 'string' || !headerVal) return false
  const actualBuf = Buffer.from(headerVal, 'utf8')
  if (actualBuf.length !== expectedTokenBuf.length) return false
  return timingSafeEqual(actualBuf, expectedTokenBuf)
}

function isJsonContentType(contentTypeHeader) {
  if (typeof contentTypeHeader !== 'string') return false
  return /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentTypeHeader.trim())
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let total = 0
    let done = false

    req.on('data', chunk => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        rejectBody(new HttpError(413, 'Request JSON body exceeds 64 KiB limit'))
        req.resume()
        return
      }
      chunks.push(chunk)
    })

    req.on('error', err => {
      if (done) return
      done = true
      rejectBody(new HttpError(400, `Request stream error: ${err.message}`))
    })

    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) {
        rejectBody(new HttpError(400, 'Empty JSON request body'))
        return
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        rejectBody(new HttpError(400, 'Malformed JSON request body'))
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        rejectBody(new HttpError(400, 'JSON body must be an object'))
        return
      }
      resolveBody(parsed)
    })
  })
}

export function openBrowser(url, platform = process.platform) {
  let cmd = null
  if (platform === 'darwin') cmd = 'open'
  else if (platform === 'linux') cmd = 'xdg-open'
  if (!cmd) return false

  try {
    const child = spawn(cmd, [url], {
      stdio: 'ignore',
      detached: true
    })
    child.on('error', () => {
      // Ignore missing opener (e.g. headless Linux without xdg-open)
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

export async function createUiServer({
  cwd = process.cwd(),
  port = 4173,
  modelsConfPath,
  guidesDir,
  env = process.env,
  debounceMs = 100,
  pollIntervalMs = 2500
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid port '${port}' (expected integer 0..65535)`)
  }

  await requireReady(env)
  const inventory = await createRepoInventory(cwd, env)
  const launch = inventory.launch
  const csrfToken = randomBytes(32).toString('hex')
  const csrfTokenBuf = Buffer.from(csrfToken, 'utf8')
  const streamGroups = new Map()
  let subscriberCount = 0
  let boundPort = port
  let heartbeatTimer = null
  let closed = false

  function removeSubscriber(group, client) {
    if (!group.clients.delete(client)) return
    subscriberCount--
    if (group.clients.size === 0) {
      if (streamGroups.get(group.repo.id) === group) streamGroups.delete(group.repo.id)
      group.watcher.close()
    }
    if (!subscriberCount && heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function sendFrame(group, client, frame) {
    try {
      if (client.write(frame)) return
    } catch {
      // A disconnected or stalled client should not hold a slot.
    }
    removeSubscriber(group, client)
    client.destroy()
  }

  function retireGroup(group) {
    for (const client of group.clients) {
      removeSubscriber(group, client)
      client.end()
    }
  }

  function ensureHeartbeat() {
    if (heartbeatTimer) return
    heartbeatTimer = setInterval(() => {
      for (const group of streamGroups.values()) {
        for (const client of group.clients) sendFrame(group, client, ': keepalive\n\n')
      }
    }, SSE_HEARTBEAT_MS)
    heartbeatTimer.unref()
  }

  function broadcastChange(group, payload) {
    if (!group || closed || streamGroups.get(group.repo.id) !== group) return
    const frame = `event: change\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of group.clients) sendFrame(group, client, frame)
  }

  async function subscribe(repo, res) {
    let group = streamGroups.get(repo.id)
    if (!group) {
      group = { repo, clients: new Set(), ready: null }
      group.watcher = createFlowWatcher({
        repo, debounceMs, pollIntervalMs,
        verify: () => inventory.verify(repo),
        onUnavailable: () => retireGroup(group),
        onChange: change => broadcastChange(group, change)
      })
      streamGroups.set(repo.id, group)
    }
    group.clients.add(res)
    subscriberCount++
    const cleanup = () => removeSubscriber(group, res)
    res.once('close', cleanup)
    res.once('error', cleanup)
    res.flushHeaders()
    ensureHeartbeat()

    group.ready ??= group.watcher.start().catch(() => retireGroup(group))
    await group.ready
    if (closed || !group.clients.has(res)) return
    sendFrame(group, res, `event: ready\ndata: ${JSON.stringify({ connectedAt: new Date().toISOString() })}\n\n`)
  }

  async function requireWriteGuards(req) {
    if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== `http://${req.headers.host}`) {
      throw new HttpError(403, 'Forbidden: mutating requests require a matching localhost Origin header')
    }
    if (req.headersDistinct['x-ass3m-token']?.length !== 1 ||
        !verifyCsrfToken(req.headers['x-ass3m-token'], csrfTokenBuf)) {
      throw new HttpError(403, 'Forbidden: missing or invalid X-Ass3m-Token CSRF header')
    }
    if (req.headersDistinct['content-type']?.length !== 1 || !isJsonContentType(req.headers['content-type'])) {
      throw new HttpError(415, 'Unsupported Media Type: expected Content-Type: application/json')
    }
    return readJsonBody(req)
  }

  async function resolveTargetWorktreePath(repo, worktreeIdParam, requireId = false) {
    if (worktreeIdParam !== undefined || requireId) {
      if (typeof worktreeIdParam !== 'string' || !worktreeIdParam) {
        throw new HttpError(400, 'Select a worktree using its ID')
      }
      const wt = await resolveWorktreeById(repo, worktreeIdParam)
      return wt.path
    }
    return repo.root
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.headersDistinct.host?.length !== 1 || !isAllowedHost(req.headers.host, boundPort)) {
        sendTextError(req, res, 403, 'Forbidden: invalid Host header')
        return
      }

      if (req.headersDistinct.origin?.length > 1 || !isAllowedOriginWhenPresent(req.headers.origin, boundPort)) {
        sendTextError(req, res, 403, 'Forbidden: cross-origin request rejected')
        return
      }

      const rawUrl = req.url || '/'
      const qIdx = rawUrl.indexOf('?')
      const originalPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
      const rawQuery = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)

      if (originalPath.includes('\0') || originalPath.includes('\\') || /%(?:00|5c)/i.test(originalPath)) {
        sendTextError(req, res, 400, 'Bad Request: invalid characters in request path')
        return
      }

      if (originalPath === '/api/repos') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendTextError(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' })
          return
        }
        if (rawQuery) throw new HttpError(400, 'Unexpected request query')
        sendJson(req, res, 200, await inventory.list())
        return
      }

      let repo
      let rawPathname = originalPath
      let apiPrefix
      if (originalPath.startsWith('/api/repos/')) {
        const scope = /^\/api\/repos\/([a-f0-9]{32})(\/.*)$/.exec(originalPath)
        if (!scope) throw new HttpError(404, 'Unknown repository route')
        const suffix = scope[2]
        if (!/^\/(?:worktrees(?:\/|$)|(?:config|doctor|events|hygiene\/delete-branch)$)/.test(suffix)) {
          throw new HttpError(404, 'Unknown repository route')
        }
        repo = inventory.get(scope[1])
        apiPrefix = `/api/repos/${scope[1]}`
        rawPathname = '/api' + suffix
      } else if (originalPath.startsWith('/api/') &&
                 originalPath !== '/api/guides' && !originalPath.startsWith('/api/guides/')) {
        throw new HttpError(404, 'Unknown API route')
      }

      if (repo) await requireReady(env)
      const query = new URLSearchParams(rawQuery)
      const acceptsWorktree = rawPathname === '/api/config' && ['GET', 'HEAD'].includes(req.method)
      if (repo && ([...query.keys()].some(key => !acceptsWorktree || key !== 'worktreeId') ||
                   query.getAll('worktreeId').length > 1)) {
        throw new HttpError(400, 'Unexpected request query')
      }
      if (repo && ['GET', 'HEAD'].includes(req.method)) await inventory.verify(repo)

      // Dedicated Write + Multi-scope Config Route: /api/config
      if (rawPathname === '/api/config') {
        if (req.method === 'GET' || req.method === 'HEAD') {
          const targetPath = await resolveTargetWorktreePath(repo, query.get('worktreeId') ?? undefined)
          const cfg = await resolveWorktreeConfig(targetPath, {
            modelsConfPath,
            env: repo.env,
            includeScopes: true
          })
          sendJson(req, res, 200, cfg)
          return
        }
        if (req.method === 'PUT' || req.method === 'DELETE') {
          const save = req.method === 'PUT'
          const body = await requireWriteGuards(req)
          const saveFields = body.scope === 'models.conf' ? MODELS_CONF_PUT_FIELDS : CONFIG_PUT_FIELDS
          requireBodyFields(body, save ? saveFields : CONFIG_DELETE_FIELDS)
          if (save && Array.isArray(body.updates)) {
            for (const item of body.updates) {
              if (item && typeof item === 'object') requireBodyFields(item, UPDATE_FIELDS)
            }
          }
          await inventory.verifyWrite(repo)
          const targetPath = await resolveTargetWorktreePath(repo, body.worktreeId, body.scope === 'worktree')
          const beforeWrite = async () => {
            await requireReady(env)
            await inventory.verify(repo)
            await verifyConfigTarget(targetPath, repo.commonDir, repo.env)
          }
          const change = save ? writeRoleConfig : deleteRoleConfig
          const cfg = await change(targetPath, body, { modelsConfPath, env: repo.env, beforeWrite })
          broadcastChange(streamGroups.get(repo.id), { reason: save ? 'config:put' : 'config:delete', at: new Date().toISOString() })
          sendJson(req, res, 200, { ok: true, config: cfg })
          return
        }
        sendTextError(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD, PUT, DELETE' })
        return
      }

      // Dedicated Write Route: /api/hygiene/delete-branch
      if (rawPathname === '/api/hygiene/delete-branch') {
        if (req.method !== 'POST') {
          sendTextError(req, res, 405, 'Method Not Allowed', { Allow: 'POST' })
          return
        }
        const body = await requireWriteGuards(req)
        requireBodyFields(body, BRANCH_DELETE_FIELDS)
        await inventory.verifyWrite(repo)
        const result = await deleteMergedLocalBranch(repo, body, () => inventory.verify(repo))
        broadcastChange(streamGroups.get(repo.id), { reason: 'hygiene:delete-branch', at: new Date().toISOString() })
        sendJson(req, res, 200, result)
        return
      }

      // All remaining routes are strictly read-only (GET and HEAD only)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendTextError(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' })
        return
      }

      if (rawPathname === '/favicon.ico') {
        applySecurityHeaders(res, false)
        res.statusCode = 204
        res.end()
        return
      }

      const staticEntry = STATIC_ROUTES.get(rawPathname)
      if (staticEntry) {
        let content = await readFile(staticEntry.file)
        if (staticEntry.injectCsrf) {
          const html = content.toString('utf8').replace('__MC_CSRF_TOKEN__', csrfToken)
          content = Buffer.from(html, 'utf8')
        }
        applySecurityHeaders(res, Boolean(staticEntry.injectCsrf))
        res.statusCode = 200
        res.setHeader('Content-Type', staticEntry.type)
        res.setHeader('Content-Length', String(content.length))
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        res.end(content)
        return
      }

      if (rawPathname === '/api/events') {
        if (closed || (req.method === 'GET' && subscriberCount >= MAX_SSE_CLIENTS)) {
          sendJson(req, res, 503, { error: 'Too many active SSE connections' })
          return
        }
        applySecurityHeaders(res, true)
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        res.setHeader('Connection', 'keep-alive')
        res.setHeader('X-Accel-Buffering', 'no')
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        req.socket?.setNoDelay?.(true)
        await subscribe(repo, res)
        return
      }

      if (rawPathname === '/api/worktrees') {
        const data = await listWorktrees(repo)
        sendJson(req, res, 200, data)
        return
      }

      if (rawPathname === '/api/doctor') {
        const data = await inspectDoctor(repo, { env: repo.env })
        sendJson(req, res, 200, data)
        return
      }

      if (rawPathname === '/api/guides') {
        const data = await listGuides({ guidesDir, env })
        sendJson(req, res, 200, data)
        return
      }

      if (rawPathname.startsWith('/api/guides/')) {
        const rawSuffix = rawPathname.slice('/api/guides/'.length)
        if (!rawSuffix) throw new HttpError(400, 'Missing guide filename')
        const rawParts = rawSuffix.split('/')
        const decodedParts = []
        for (const p of rawParts) {
          if (p === '.' || p === '..') throw new HttpError(403, 'Path traversal rejected')
          let dec
          try {
            dec = decodeURIComponent(p)
          } catch {
            throw new HttpError(400, 'Malformed URI encoding')
          }
          if (dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\')) {
            throw new HttpError(403, 'Path traversal rejected')
          }
          decodedParts.push(dec)
        }
        if (decodedParts.length !== 1 || !decodedParts[0]) {
          throw new HttpError(403, 'Nested guide paths are not allowed')
        }
        const guide = await readGuide(decodedParts[0], { guidesDir, env })
        sendJson(req, res, 200, guide)
        return
      }

      const assetsPrefixMatch = /^\/api\/worktrees\/([^/]+)\/assets\/(.*)$/.exec(rawPathname)
      if (assetsPrefixMatch) {
        let wtId
        try {
          wtId = decodeURIComponent(assetsPrefixMatch[1])
        } catch {
          throw new HttpError(400, 'Malformed worktree ID')
        }
        const rawSubpath = assetsPrefixMatch[2]
        const wt = await resolveWorktreeById(repo, wtId)
        const { handle, size, contentType } = await openWorktreeTestAsset(wt.path, rawSubpath)
        applySecurityHeaders(res, true)
        res.statusCode = 200
        res.setHeader('Content-Type', contentType)
        res.setHeader('Content-Length', String(size))
        if (req.method === 'HEAD') {
          await handle.close().catch(() => {})
          res.end()
          return
        }
        const stream = handle.createReadStream({ autoClose: true })
        await pipeline(stream, res).catch(() => {
          handle.close().catch(() => {})
        })
        return
      }

      const segments = rawPathname.split('/').filter(Boolean)
      for (const seg of segments) {
        if (seg === '.' || seg === '..') {
          throw new HttpError(403, 'Path traversal rejected')
        }
        let dec
        try {
          dec = decodeURIComponent(seg)
        } catch {
          throw new HttpError(400, 'Malformed URI encoding')
        }
        if (dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\') || dec.includes('\0')) {
          throw new HttpError(403, 'Path traversal rejected')
        }
      }

      if (segments[0] === 'api' && segments[1] === 'worktrees' && segments.length >= 4) {
        const wtId = decodeURIComponent(segments[2])
        const resource = segments[3]

        if (resource === 'plan' && segments.length === 4) {
          const wt = await resolveWorktreeById(repo, wtId)
          const plan = await readWorktreePlan(wt.path)
          sendJson(req, res, 200, plan)
          return
        }

        if (resource === 'reviews' && segments.length === 4) {
          const wt = await resolveWorktreeById(repo, wtId)
          const reviews = await listWorktreeReviews(wt.path, repo.env)
          sendJson(req, res, 200, reviews)
          return
        }

        if (resource === 'reviews' && segments.length === 5) {
          const wt = await resolveWorktreeById(repo, wtId)
          const name = decodeURIComponent(segments[4])
          const review = await readWorktreeReview(wt.path, name, repo.env)
          sendJson(req, res, 200, review)
          return
        }

        if (resource === 'tests' && segments.length === 4) {
          const wt = await resolveWorktreeById(repo, wtId)
          const tests = await listWorktreeTests(wt.path, wt.id, apiPrefix, repo.env)
          sendJson(req, res, 200, tests)
          return
        }

        if (resource === 'tests' && segments.length === 5) {
          const wt = await resolveWorktreeById(repo, wtId)
          const name = decodeURIComponent(segments[4])
          const report = await readWorktreeTestReport(wt.path, name, repo.env)
          sendJson(req, res, 200, report)
          return
        }

        if (resource === 'config' && segments.length === 4) {
          const wt = await resolveWorktreeById(repo, wtId)
          const cfg = await resolveWorktreeConfig(wt.path, { modelsConfPath, env: repo.env })
          sendJson(req, res, 200, cfg)
          return
        }
      }

      sendTextError(req, res, 404, 'Not Found')
    } catch (err) {
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (err instanceof HttpError) {
        sendTextError(req, res, err.status, err.message)
        return
      }
      sendTextError(req, res, 500, 'Internal Server Error')
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    const onError = err => {
      server.removeListener('listening', onListening)
      rejectListen(err)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      const addr = server.address()
      boundPort = typeof addr === 'object' && addr ? addr.port : port
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })

  const url = `http://127.0.0.1:${boundPort}`

  async function close() {
    if (closed) return
    closed = true
    for (const group of streamGroups.values()) retireGroup(group)
    server.closeIdleConnections?.()
    await new Promise(resolveClose => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })
  }

  return {
    server,
    repo: launch,
    host: '127.0.0.1',
    port: boundPort,
    url,
    csrfToken,
    close
  }
}

function parseCliArgs(argv) {
  let port = 4173
  let noOpen = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--no-open') {
      noOpen = true
    } else if (arg === '--port') {
      if (i + 1 >= argv.length) {
        throw new Error('usage: ass3m ui [--port <0..65535>] [--no-open]')
      }
      port = parsePortValue(argv[++i])
    } else if (arg.startsWith('--port=')) {
      port = parsePortValue(arg.slice('--port='.length))
    } else {
      throw new Error(`unknown option for ui: ${arg} (usage: ass3m ui [--port <0..65535>] [--no-open])`)
    }
  }
  return { port, noOpen }
}

function parsePortValue(raw) {
  if (!/^[0-9]{1,5}$/.test(raw)) {
    throw new Error(`invalid port '${raw}' (expected integer 0..65535)`)
  }
  const n = Number.parseInt(raw, 10)
  if (n < 0 || n > 65535) {
    throw new Error(`invalid port '${raw}' (expected integer 0..65535)`)
  }
  return n
}

function isDirectCliInvocation() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

async function runCli() {
  let parsed
  try {
    parsed = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`ass3m ui: ${err.message}\n`)
    process.exit(1)
  }

  let instance
  try {
    instance = await createUiServer({
      cwd: process.cwd(),
      port: parsed.port
    })
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      process.stderr.write(
        `ass3m ui: port ${parsed.port} is already in use on 127.0.0.1; pass --port <other> (or --port 0)\n`
      )
      process.exit(1)
    }
    if (err && err.code === 'ENOTGIT') {
      process.stderr.write(`ass3m ui: not inside a Git repository (${process.cwd()})\n`)
      process.exit(1)
    }
    process.stderr.write(`ass3m ui: ${err?.message || String(err)}\n`)
    process.exit(1)
  }

  process.stdout.write(`ASS3M UI listening at ${instance.url} (${instance.repo.name})\n`)

  if (!parsed.noOpen) {
    openBrowser(instance.url)
  }

  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    instance.close().finally(() => {
      process.exit(0)
    })
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (isDirectCliInvocation()) {
  runCli()
}
