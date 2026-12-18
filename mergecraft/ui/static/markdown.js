const RASTER_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function hasSafePathSegments(relPath) {
  if (!relPath || relPath.includes('\\') || /[\x00-\x1f\x7f]/.test(relPath)) return false
  const parts = relPath.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false
    try {
      const dec = decodeURIComponent(part)
      if (!dec || dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\')) return false
    } catch {
      return false
    }
  }
  return true
}

export function sanitizeUrl(rawUrl, options = {}) {
  const { forImage = false, assetBaseUrl = '' } = options
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null

  const flowTestPrefix = trimmed.startsWith('./.flow/test/')
    ? trimmed.slice('./.flow/test/'.length)
    : trimmed.startsWith('.flow/test/')
      ? trimmed.slice('.flow/test/'.length)
      : null

  if (flowTestPrefix !== null && assetBaseUrl) {
    if (hasSafePathSegments(flowTestPrefix) && RASTER_EXT_RE.test(flowTestPrefix)) {
      const encoded = flowTestPrefix
        .split('/')
        .map(seg => encodeURIComponent(decodeURIComponent(seg)))
        .join('/')
      const base = assetBaseUrl.endsWith('/') ? assetBaseUrl.slice(0, -1) : assetBaseUrl
      return `${base}/${encoded}`
    }
    return null
  }

  if (!forImage && trimmed.startsWith('#')) {
    return /^#[A-Za-z0-9_.:-]*$/.test(trimmed) ? trimmed : null
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\')) {
    const qIdx = trimmed.search(/[?#]/)
    const pathname = qIdx === -1 ? trimmed : trimmed.slice(0, qIdx)
    const suffix = qIdx === -1 ? '' : trimmed.slice(qIdx)
    if (!hasSafePathSegments(pathname.slice(1))) return null
    if (forImage) {
      return RASTER_EXT_RE.test(pathname) ? pathname + suffix : null
    }
    return pathname + suffix
  }

  const headBeforeSlash = trimmed.split(/[/?#]/, 1)[0]
  if (!headBeforeSlash.includes(':')) {
    return null
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  const protocol = parsed.protocol.toLowerCase()
  if (forImage) {
    return null
  }

  if (protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:') {
    return parsed.href
  }

  return null
}

function formatEmphasis(escapedText) {
  let out = escapedText
  out = out.replace(/\*\*\*(?!\s)(.+?)(?<!\s)\*\*\*/g, '<strong><em>$1</em></strong>')
  out = out.replace(/\*\*(?!\s)(.+?)(?<!\s)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[\s(])__(?!\s)(.+?)(?<!\s)__(?=[\s).,!?:;]|$)/g, '$1<strong>$2</strong>')
  out = out.replace(/\*(?!\s)([^*]+?)(?<!\s)\*/g, '<em>$1</em>')
  out = out.replace(/(^|[\s(])_(?!\s)([^_]+?)(?<!\s)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>')
  out = out.replace(/~~(?!\s)(.+?)(?<!\s)~~/g, '<del>$1</del>')
  return out
}

function splitLinkDestination(rawInner) {
  const trimmed = rawInner.trim()
  if (!trimmed) return { url: '', title: '' }

  if (trimmed.startsWith('<')) {
    const closeAngle = trimmed.indexOf('>')
    if (closeAngle !== -1) {
      const url = trimmed.slice(1, closeAngle).trim()
      const rest = trimmed.slice(closeAngle + 1).trim()
      const titleMatch = /^(?:"([^"]*)"|'([^']*)')$/.exec(rest)
      return { url, title: titleMatch ? (titleMatch[1] ?? titleMatch[2] ?? '') : '' }
    }
  }

  const titleMatch = /^(\S+)\s+(?:"([^"]*)"|'([^']*)')$/.exec(trimmed)
  if (titleMatch) {
    return { url: titleMatch[1], title: titleMatch[2] ?? titleMatch[3] ?? '' }
  }
  return { url: trimmed, title: '' }
}

function scanLinksAndImages(input, makeToken, options) {
  let result = ''
  let i = 0
  const len = input.length

  while (i < len) {
    const isImage = input[i] === '!' && input[i + 1] === '['
    const isLink = input[i] === '['

    if (!isImage && !isLink) {
      result += input[i]
      i += 1
      continue
    }

    const labelStart = isImage ? i + 2 : i + 1
    let bracketDepth = 1
    let cursor = labelStart
    while (cursor < len && bracketDepth > 0) {
      if (input[cursor] === '\\' && cursor + 1 < len) {
        cursor += 2
        continue
      }
      if (input[cursor] === '[') bracketDepth += 1
      else if (input[cursor] === ']') bracketDepth -= 1
      cursor += 1
    }

    if (bracketDepth !== 0 || input[cursor] !== '(') {
      result += input[i]
      i += 1
      continue
    }

    const labelRaw = input.slice(labelStart, cursor - 1)
    const destStart = cursor + 1
    let parenDepth = 1
    let destCursor = destStart
    let inQuotes = null
    while (destCursor < len && parenDepth > 0) {
      const ch = input[destCursor]
      if (ch === '\\' && destCursor + 1 < len) {
        destCursor += 2
        continue
      }
      if (inQuotes) {
        if (ch === inQuotes) inQuotes = null
      } else if (ch === '"' || ch === "'") {
        inQuotes = ch
      } else if (ch === '(') {
        parenDepth += 1
      } else if (ch === ')') {
        parenDepth -= 1
      }
      destCursor += 1
    }

    if (parenDepth !== 0) {
      result += input[i]
      i += 1
      continue
    }

    const destRaw = input.slice(destStart, destCursor - 1)
    const { url, title } = splitLinkDestination(destRaw)

    if (isImage) {
      const safeSrc = sanitizeUrl(url, { forImage: true, assetBaseUrl: options.assetBaseUrl })
      const externalSafeHref = !safeSrc ? sanitizeUrl(url, { forImage: false }) : null
      const altEscaped = escapeHtml(labelRaw || 'image')
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''

      if (safeSrc) {
        result += makeToken(
          `<img class="md-img" src="${escapeHtml(safeSrc)}" alt="${altEscaped}"${titleAttr} loading="lazy">`
        )
      } else if (externalSafeHref && /^https?:\/\//i.test(externalSafeHref)) {
        result += makeToken(
          `<a class="md-link md-image-link" href="${escapeHtml(externalSafeHref)}" target="_blank" rel="noopener noreferrer">${altEscaped}</a>`
        )
      } else {
        result += makeToken(`<span class="md-blocked-image">${altEscaped}</span>`)
      }
    } else {
      const safeHref = sanitizeUrl(url, { forImage: false, assetBaseUrl: options.assetBaseUrl })
      const labelHtml = renderInline(labelRaw, options, false)
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''

      if (safeHref) {
        const externalAttrs = safeHref.startsWith('#')
          ? ''
          : ' target="_blank" rel="noopener noreferrer"'
        result += makeToken(
          `<a class="md-link" href="${escapeHtml(safeHref)}"${titleAttr}${externalAttrs}>${labelHtml}</a>`
        )
      } else {
        result += makeToken(`<span class="md-blocked-link">${labelHtml}</span>`)
      }
    }

    i = destCursor
  }

  return result
}

function renderInline(rawText, options = {}, allowLinks = true) {
  const clean = String(rawText ?? '').replace(/\u0000/g, '')
  const tokens = []
  const makeToken = html => {
    const id = tokens.length
    tokens.push(html)
    return `\u0000TOK${id}\u0000`
  }

  let working = clean.replace(/(`+)([\s\S]+?)\1/g, (_m, _ticks, code) => {
    const normalized = code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0
      ? code.slice(1, -1)
      : code
    return makeToken(`<code class="md-code">${escapeHtml(normalized)}</code>`)
  })

  if (allowLinks) {
    working = working.replace(/<(https?:\/\/[^\s<>]+)>/gi, (full, url) => {
      const safe = sanitizeUrl(url, { forImage: false })
      if (!safe) return full
      const escaped = escapeHtml(safe)
      return makeToken(
        `<a class="md-link" href="${escaped}" target="_blank" rel="noopener noreferrer">${escaped}</a>`
      )
    })
    working = scanLinksAndImages(working, makeToken, options)
  }

  let escaped = escapeHtml(working)
  escaped = escaped.replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1')
  escaped = formatEmphasis(escaped)

  return escaped.replace(/\u0000TOK(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] ?? '')
}

function splitTableCells(line) {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)

  const cells = []
  let current = ''
  let inTicks = 0
  let i = 0

  while (i < trimmed.length) {
    const ch = trimmed[i]
    if (ch === '\\' && i + 1 < trimmed.length) {
      if (trimmed[i + 1] === '|' && inTicks === 0) {
        current += '|'
        i += 2
        continue
      }
      current += ch + trimmed[i + 1]
      i += 2
      continue
    }
    if (ch === '`') {
      let count = 1
      while (trimmed[i + count] === '`') count += 1
      if (inTicks === 0) inTicks = count
      else if (inTicks === count) inTicks = 0
      current += '`'.repeat(count)
      i += count
      continue
    }
    if (ch === '|' && inTicks === 0) {
      cells.push(current.trim())
      current = ''
      i += 1
      continue
    }
    current += ch
    i += 1
  }
  cells.push(current.trim())
  return cells
}

function parseTableDelimiter(line, expectedCols) {
  if (!line || !line.includes('|') && !line.includes('-')) return null
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return null
  const cells = splitTableCells(trimmed)
  if (cells.length === 0 || (expectedCols > 0 && cells.length !== expectedCols)) return null

  const aligns = []
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) aligns.push('align-center')
    else if (right) aligns.push('align-right')
    else aligns.push('align-left')
  }
  return aligns
}

function isFenceOpen(line) {
  const match = /^ {0,3}(`{3,}|~{3,})([^`~]*)$/.exec(line)
  if (!match) return null
  return {
    char: match[1][0],
    len: match[1].length,
    lang: match[2].trim().split(/\s+/, 1)[0] || ''
  }
}

function isHorizontalRule(line) {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)
}

function matchHeading(line) {
  return /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*$/.exec(line)
}

function matchListItem(line) {
  const match = /^( *)([-*+]|\d+\.)[ \t]+(.*)$/.exec(line)
  if (!match) return null
  return {
    indent: match[1].length,
    ordered: /\d+\./.test(match[2]),
    content: match[3]
  }
}

function renderListBlocks(lines, startIdx, options) {
  const first = matchListItem(lines[startIdx])
  const baseIndent = first.indent
  const ordered = first.ordered
  const tag = ordered ? 'ol' : 'ul'
  const items = []
  let i = startIdx

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      const nextNonEmpty = lines[i + 1]
      if (!nextNonEmpty) break
      const nextItem = matchListItem(nextNonEmpty)
      if (!nextItem || nextItem.indent < baseIndent) break
      i += 1
      continue
    }

    if (isHorizontalRule(line) || isFenceOpen(line) || matchHeading(line)) break

    const itemMatch = matchListItem(line)
    if (!itemMatch) {
      if (items.length > 0 && /^\s{2,}/.test(line)) {
        items[items.length - 1].extraLines.push(line.trim())
        i += 1
        continue
      }
      break
    }

    if (itemMatch.indent < baseIndent) break
    if (itemMatch.indent === baseIndent && itemMatch.ordered !== ordered) break

    if (itemMatch.indent > baseIndent && items.length > 0) {
      const nested = renderListBlocks(lines, i, options)
      items[items.length - 1].nestedHtml.push(nested.html)
      i = nested.nextIndex
      continue
    }

    items.push({
      raw: itemMatch.content,
      extraLines: [],
      nestedHtml: []
    })
    i += 1
  }

  const liHtml = items.map(item => {
    const combined = [item.raw, ...item.extraLines].join(' ')
    const taskMatch = /^\[([ xX])\][ \t]+([\s\S]*)$/.exec(combined)
    let inner
    let liClass = ''
    if (taskMatch) {
      const checked = taskMatch[1].toLowerCase() === 'x'
      liClass = ' class="md-task-item"'
      inner = `<input type="checkbox" class="md-checkbox" disabled${checked ? ' checked' : ''}><span>${renderInline(taskMatch[2], options)}</span>`
    } else {
      inner = renderInline(combined, options)
    }
    const nested = item.nestedHtml.length > 0 ? '\n' + item.nestedHtml.join('\n') : ''
    return `<li${liClass}>${inner}${nested}</li>`
  })

  return {
    html: `<${tag} class="md-list">\n${liHtml.join('\n')}\n</${tag}>`,
    nextIndex: i
  }
}

export function renderMarkdown(markdown, options = {}) {
  const normalized = String(markdown ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n')
  if (!normalized.trim()) return ''

  const lines = normalized.split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    if (!line.trim()) {
      i += 1
      continue
    }

    const fence = isFenceOpen(line)
    if (fence) {
      const codeLines = []
      i += 1
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`)
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      const langAttr = fence.lang ? ` data-lang="${escapeHtml(fence.lang)}"` : ''
      const langBadge = fence.lang
        ? `<div class="md-code-header"><span class="md-code-lang">${escapeHtml(fence.lang)}</span></div>`
        : ''
      blocks.push(
        `<div class="md-code-block">${langBadge}<pre class="md-pre"><code class="md-code"${langAttr}>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`
      )
      continue
    }

    const heading = matchHeading(line)
    if (heading) {
      const level = heading[1].length
      blocks.push(`<h${level} class="md-h md-h${level}">${renderInline(heading[2], options)}</h${level}>`)
      i += 1
      continue
    }

    if (isHorizontalRule(line)) {
      blocks.push('<hr class="md-hr">')
      i += 1
      continue
    }

    if (/^ {0,3}>/.test(line)) {
      const quoteLines = []
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^ {0,3}> ?/, ''))
        i += 1
      }
      blocks.push(`<blockquote class="md-quote">${renderMarkdown(quoteLines.join('\n'), options)}</blockquote>`)
      continue
    }

    if (line.includes('|') && i + 1 < lines.length) {
      const headerCells = splitTableCells(line)
      const aligns = parseTableDelimiter(lines[i + 1], headerCells.length)
      if (aligns) {
        const theadCells = headerCells
          .map((cell, idx) => `<th class="${aligns[idx]}">${renderInline(cell, options)}</th>`)
          .join('')
        i += 2
        const bodyRows = []
        while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isFenceOpen(lines[i])) {
          const rowCells = splitTableCells(lines[i])
          const tds = aligns
            .map((alignClass, colIdx) => `<td class="${alignClass}">${renderInline(rowCells[colIdx] ?? '', options)}</td>`)
            .join('')
          bodyRows.push(`<tr>${tds}</tr>`)
          i += 1
        }
        const tbodyHtml = bodyRows.length > 0 ? `<tbody>\n${bodyRows.join('\n')}\n</tbody>` : ''
        blocks.push(
          `<div class="md-table-wrap"><table class="md-table"><thead><tr>${theadCells}</tr></thead>${tbodyHtml}</table></div>`
        )
        continue
      }
    }

    if (matchListItem(line)) {
      const listBlock = renderListBlocks(lines, i, options)
      blocks.push(listBlock.html)
      i = listBlock.nextIndex
      continue
    }

    const paraLines = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !isFenceOpen(lines[i]) &&
      !matchHeading(lines[i]) &&
      !isHorizontalRule(lines[i]) &&
      !/^ {0,3}>/.test(lines[i]) &&
      !matchListItem(lines[i])
    ) {
      if (lines[i].includes('|') && i + 1 < lines.length) {
        const candidateHeaders = splitTableCells(lines[i])
        if (parseTableDelimiter(lines[i + 1], candidateHeaders.length)) break
      }
      paraLines.push(lines[i].trim())
      i += 1
    }
    if (paraLines.length > 0) {
      blocks.push(`<p class="md-p">${paraLines.map(l => renderInline(l, options)).join('<br>')}</p>`)
    } else {
      i += 1
    }
  }

  return blocks.join('\n')
}
