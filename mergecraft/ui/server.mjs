import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { resolveWorktreeConfig } from './config.mjs'
import {
  HttpError,
  discoverRepo,
  listWorktreeReviews,
  listWorktreeTests,
  listWorktrees,
  openWorktreeTestAsset,
  readWorktreePlan,
  readWorktreeReview,
  readWorktreeTestReport,
  resolveWorktreeById
} from './flow.mjs'
import { createFlowWatcher } from './watcher.mjs'

const UI_DIR = dirname(fileURLToPath(import.meta.url))
const STATIC_DIR = join(UI_DIR, 'static')

export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

const STATIC_ROUTES = new Map([
  ['/', { file: join(STATIC_DIR, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/static/styles.css', { file: join(STATIC_DIR, 'styles.css'), type: 'text/css; charset=utf-8' }],
  ['/static/app.js', { file: join(STATIC_DIR, 'app.js'), type: 'text/javascript; charset=utf-8' }],
  ['/static/markdown.js', { file: join(STATIC_DIR, 'markdown.js'), type: 'text/javascript; charset=utf-8' }]
])

const MAX_SSE_CLIENTS = 32
const SSE_HEARTBEAT_MS = 25000

function applySecurityHeaders(res, isApi = false) {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cache-Control', isApi ? 'no-store' : 'no-cache')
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
  const normalized = hostHeader.trim().toLowerCase()
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`
}

function isAllowedOrigin(originHeader, boundPort) {
  if (originHeader === undefined) return true
  if (typeof originHeader !== 'string' || !originHeader) return false
  const normalized = originHeader.trim().toLowerCase()
  return normalized === `http://127.0.0.1:${boundPort}` || normalized === `http://localhost:${boundPort}`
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
  env = process.env,
  debounceMs = 100,
  pollIntervalMs = 2500
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid port '${port}' (expected integer 0..65535)`)
  }

  const repo = await discoverRepo(cwd)
  const sseClients = new Set()
  let boundPort = port
  let heartbeatTimer = null
  let closed = false

  function ensureHeartbeat() {
    if (heartbeatTimer || sseClients.size === 0) return
    heartbeatTimer = setInterval(() => {
      for (const client of [...sseClients]) {
        try {
          client.write(': keepalive\n\n')
        } catch {
          sseClients.delete(client)
        }
      }
      if (sseClients.size === 0 && heartbeatTimer) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
    }, SSE_HEARTBEAT_MS)
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
  }

  function broadcastChange(payload) {
    if (closed || sseClients.size === 0) return
    const frame = `event: change\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of [...sseClients]) {
      try {
        client.write(frame)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  const watcher = createFlowWatcher({
    cwd,
    onChange: broadcastChange,
    debounceMs,
    pollIntervalMs
  })

  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, boundPort)) {
        sendTextError(req, res, 403, 'Forbidden: invalid Host header')
        return
      }

      if (!isAllowedOrigin(req.headers.origin, boundPort)) {
        sendTextError(req, res, 403, 'Forbidden: cross-origin request rejected')
        return
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendTextError(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' })
        return
      }

      const rawUrl = req.url || '/'
      const qIdx = rawUrl.indexOf('?')
      const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)

      if (rawPathname.includes('\0') || rawPathname.includes('\\') || /%(?:00|5c)/i.test(rawPathname)) {
        sendTextError(req, res, 400, 'Bad Request: invalid characters in request path')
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
        const content = await readFile(staticEntry.file)
        applySecurityHeaders(res, false)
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
        if (sseClients.size >= MAX_SSE_CLIENTS) {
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
        res.flushHeaders()
        req.socket?.setNoDelay?.(true)
        sseClients.add(res)
        ensureHeartbeat()
        res.write(`event: ready\ndata: ${JSON.stringify({ connectedAt: new Date().toISOString() })}\n\n`)

        const cleanup = () => {
          sseClients.delete(res)
          if (sseClients.size === 0 && heartbeatTimer) {
            clearInterval(heartbeatTimer)
            heartbeatTimer = null
          }
        }
        req.on('close', cleanup)
        res.on('close', cleanup)
        return
      }

      if (rawPathname === '/api/worktrees') {
        const data = await listWorktrees(cwd)
        sendJson(req, res, 200, data)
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
        const wt = await resolveWorktreeById(cwd, wtId)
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
          const wt = await resolveWorktreeById(cwd, wtId)
          const plan = await readWorktreePlan(wt.path)
          sendJson(req, res, 200, plan)
          return
        }

        if (resource === 'reviews' && segments.length === 4) {
          const wt = await resolveWorktreeById(cwd, wtId)
          const reviews = await listWorktreeReviews(wt.path)
          sendJson(req, res, 200, reviews)
          return
        }

        if (resource === 'reviews' && segments.length === 5) {
          const wt = await resolveWorktreeById(cwd, wtId)
          const name = decodeURIComponent(segments[4])
          const review = await readWorktreeReview(wt.path, name)
          sendJson(req, res, 200, review)
          return
        }

        if (resource === 'tests' && segments.length === 4) {
          const wt = await resolveWorktreeById(cwd, wtId)
          const tests = await listWorktreeTests(wt.path, wt.id)
          sendJson(req, res, 200, tests)
          return
        }

        if (resource === 'tests' && segments.length === 5) {
          const wt = await resolveWorktreeById(cwd, wtId)
          const name = decodeURIComponent(segments[4])
          const report = await readWorktreeTestReport(wt.path, name)
          sendJson(req, res, 200, report)
          return
        }

        if (resource === 'config' && segments.length === 4) {
          const wt = await resolveWorktreeById(cwd, wtId)
          const cfg = await resolveWorktreeConfig(wt.path, { modelsConfPath, env })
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

  try {
    await watcher.start()
  } catch (err) {
    server.close()
    throw err
  }

  const url = `http://127.0.0.1:${boundPort}`

  async function close() {
    if (closed) return
    closed = true
    watcher.close()
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    for (const client of [...sseClients]) {
      try {
        client.end()
      } catch {
        // Ignore
      }
    }
    sseClients.clear()
    server.closeIdleConnections?.()
    await new Promise(resolveClose => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })
  }

  return {
    server,
    repo,
    host: '127.0.0.1',
    port: boundPort,
    url,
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
        throw new Error('usage: mergecraft ui [--port <0..65535>] [--no-open]')
      }
      port = parsePortValue(argv[++i])
    } else if (arg.startsWith('--port=')) {
      port = parsePortValue(arg.slice('--port='.length))
    } else {
      throw new Error(`unknown option for ui: ${arg} (usage: mergecraft ui [--port <0..65535>] [--no-open])`)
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
    process.stderr.write(`mergecraft ui: ${err.message}\n`)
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
        `mergecraft ui: port ${parsed.port} is already in use on 127.0.0.1; pass --port <other> (or --port 0)\n`
      )
      process.exit(1)
    }
    if (err && err.code === 'ENOTGIT') {
      process.stderr.write(`mergecraft ui: not inside a Git repository (${process.cwd()})\n`)
      process.exit(1)
    }
    process.stderr.write(`mergecraft ui: ${err?.message || String(err)}\n`)
    process.exit(1)
  }

  process.stdout.write(`Mergecraft UI listening at ${instance.url} (${instance.repo.name})\n`)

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
