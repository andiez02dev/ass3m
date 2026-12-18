import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HttpError } from './flow.mjs'

const UI_DIR = dirname(fileURLToPath(import.meta.url))
const MAX_GUIDE_BYTES = 524288
const OPEN_NOFOLLOW_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK || 0)

const GUIDE_FILES = [
  'lead.md', 'builder.md', 'reviewer.md', 'tester.md', 'commit-policy.md',
  'plan.template.md', 'review.template.md', 'repo-profile.template.md',
  'builder-request.template.md', 'reviewer-request.template.md', 'tester-request.template.md'
]

export async function resolveGuidesRoot({ guidesDir, env = process.env } = {}) {
  const candidates = []
  if (guidesDir) {
    candidates.push(resolve(guidesDir))
  } else {
    candidates.push(resolve(UI_DIR, '..', '..', 'agents', 'mergecraft'))
    const home = env.HOME || homedir()
    candidates.push(join(home, '.agents', 'mergecraft'))
  }

  for (const candidate of candidates) {
    try {
      const st = await stat(candidate)
      if (st.isDirectory()) {
        return await realpath(candidate)
      }
    } catch {
      // Try next candidate
    }
  }
  return null
}

function extractTitle(markdown, fallbackName) {
  const match = /^#\s+(.+)$/m.exec(markdown)
  return match ? match[1].trim() : fallbackName
}

async function readSafeGuideBytes(guidesRootReal, fileName, maxBytes) {
  const candidatePath = join(guidesRootReal, fileName)
  let lst
  try {
    lst = await lstat(candidatePath)
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new HttpError(404, 'Guide not found')
    throw new HttpError(403, 'Guide inaccessible')
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new HttpError(403, 'Symlinked or non-regular guide file rejected')
  }

  let resolved
  try {
    resolved = await realpath(candidatePath)
  } catch {
    throw new HttpError(403, 'Unable to resolve guide path')
  }
  if (!resolved.startsWith(guidesRootReal + sep)) {
    throw new HttpError(403, 'Guide escapes agents/mergecraft boundary')
  }

  let handle
  try {
    handle = await open(resolved, OPEN_NOFOLLOW_FLAGS)
    const st = await handle.stat()
    if (!st.isFile()) throw new HttpError(403, 'Guide must be a regular file')
    const toRead = Math.min(st.size, maxBytes)
    const buf = Buffer.alloc(toRead)
    let offset = 0
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return {
      text: buf.toString('utf8', 0, offset).replace(/\r\n?/g, '\n'),
      size: st.size,
      truncated: st.size > offset
    }
  } finally {
    await handle?.close()
  }
}

export async function listGuides(options = {}) {
  const rootReal = await resolveGuidesRoot(options)
  if (!rootReal) {
    return { directory: null, guides: [] }
  }

  const guides = []
  for (const name of GUIDE_FILES) {
    try {
      const snippet = await readSafeGuideBytes(rootReal, name, 4096)
      const isTemplate = name.endsWith('.template.md')
      guides.push({
        name,
        title: extractTitle(snippet.text, name),
        kind: isTemplate ? 'template' : 'guide',
        relPath: `agents/mergecraft/${name}`,
        size: snippet.size
      })
    } catch {
      // Skip symlinks or unreadable entries
    }
  }

  return {
    directory: rootReal,
    guides
  }
}

export async function readGuide(name, options = {}) {
  if (typeof name !== 'string' || !name) {
    throw new HttpError(400, 'Missing guide filename')
  }
  if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new HttpError(403, 'Path traversal rejected')
  }
  if (!GUIDE_FILES.includes(name)) {
    throw new HttpError(404, 'Guide not found')
  }

  const rootReal = await resolveGuidesRoot(options)
  if (!rootReal) {
    throw new HttpError(404, 'Guides directory not found')
  }

  const content = await readSafeGuideBytes(rootReal, name, MAX_GUIDE_BYTES)
  return {
    name,
    title: extractTitle(content.text, name),
    kind: name.endsWith('.template.md') ? 'template' : 'guide',
    relPath: `agents/mergecraft/${name}`,
    size: content.size,
    truncated: content.truncated,
    markdown: content.text
  }
}
