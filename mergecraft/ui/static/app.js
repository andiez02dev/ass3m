import { escapeHtml, renderMarkdown } from './markdown.js'

const THEME_STORAGE_KEY = 'mergecraft-ui-theme'
const TAB_ORDER = ['plan', 'reviews', 'tests', 'config']

const state = {
  repo: null,
  worktrees: [],
  selectedWorktreeId: null,
  activeFilter: 'all',
  searchQuery: '',
  activeTab: 'plan',
  selectedReviewByWt: new Map(),
  selectedTestByWt: new Map(),
  sidebarOpen: false,
  lightbox: {
    open: false,
    images: [],
    index: 0,
    opener: null
  },
  refreshPromise: null,
  detailSeq: 0
}

const dom = {
  sidebarToggle: document.getElementById('sidebar-toggle'),
  sidebarBackdrop: document.getElementById('sidebar-backdrop'),
  sidebar: document.getElementById('sidebar'),
  repoName: document.getElementById('repo-name'),
  ssePill: document.getElementById('sse-pill'),
  sseLabel: document.getElementById('sse-label'),
  refreshBtn: document.getElementById('refresh-btn'),
  themeToggle: document.getElementById('theme-toggle'),
  themeLabel: document.getElementById('theme-label'),
  filterButtons: [...document.querySelectorAll('.filter-chip')],
  countAll: document.getElementById('count-all'),
  countActive: document.getElementById('count-active'),
  countReview: document.getElementById('count-review'),
  countAttention: document.getElementById('count-attention'),
  searchInput: document.getElementById('search-input'),
  searchClear: document.getElementById('search-clear'),
  worktreeList: document.getElementById('worktree-list'),
  globalError: document.getElementById('global-error'),
  detailEmpty: document.getElementById('detail-empty'),
  detailShell: document.getElementById('detail-shell'),
  detailWtName: document.getElementById('detail-wt-name'),
  detailMainBadge: document.getElementById('detail-main-badge'),
  detailTicketBadge: document.getElementById('detail-ticket-badge'),
  detailPhaseBadge: document.getElementById('detail-phase-badge'),
  detailBranch: document.getElementById('detail-branch'),
  detailSha: document.getElementById('detail-sha'),
  detailPath: document.getElementById('detail-path'),
  tabButtons: [...document.querySelectorAll('.detail-tab')],
  tabCountReviews: document.getElementById('tab-count-reviews'),
  tabCountTests: document.getElementById('tab-count-tests'),
  panels: {
    plan: document.getElementById('panel-plan'),
    reviews: document.getElementById('panel-reviews'),
    tests: document.getElementById('panel-tests'),
    config: document.getElementById('panel-config')
  },
  contents: {
    plan: document.getElementById('plan-content'),
    reviews: document.getElementById('reviews-content'),
    tests: document.getElementById('tests-content'),
    config: document.getElementById('config-content')
  },
  lightbox: document.getElementById('lightbox'),
  lightboxBackdrop: document.getElementById('lightbox-backdrop'),
  lightboxCaption: document.getElementById('lightbox-caption'),
  lightboxCounter: document.getElementById('lightbox-counter'),
  lightboxImg: document.getElementById('lightbox-img'),
  lightboxPrev: document.getElementById('lightbox-prev'),
  lightboxNext: document.getElementById('lightbox-next'),
  lightboxClose: document.getElementById('lightbox-close')
}

function initTheme() {
  let saved = null
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY)
  } catch {
    saved = null
  }
  const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
  const theme = saved === 'light' || saved === 'dark' ? saved : (prefersLight ? 'light' : 'dark')
  applyTheme(theme, false)
}

function applyTheme(theme, persist = true) {
  document.documentElement.setAttribute('data-theme', theme)
  dom.themeLabel.textContent = theme === 'dark' ? 'Light' : 'Dark'
  dom.themeToggle.setAttribute(
    'aria-label',
    theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
  )
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      // Ignore storage quota / privacy restrictions
    }
  }
}

function phaseBadgeClass(phase) {
  switch (phase) {
    case 'review-pass':
    case 'built':
      return 'badge-success'
    case 'building':
      return 'badge-info'
    case 'planned':
      return 'badge-planned'
    case 'changes':
      return 'badge-danger'
    case 'review-outdated':
    case 'review-unverified':
    case 'unavailable':
    case 'unknown':
      return 'badge-warn'
    default:
      return 'badge-neutral'
  }
}

function verdictBadgeClass(verdict) {
  if (!verdict) return 'badge-neutral'
  if (verdict === 'PASS') return 'badge-success'
  if (verdict === 'CHANGES' || verdict.startsWith('FAIL') || verdict.startsWith('BLOCKED')) return 'badge-danger'
  return 'badge-warn'
}

function matchesSearch(wt, query) {
  if (!query) return true
  const q = query.toLowerCase()
  const haystacks = [wt.name || '', wt.branch || '', wt.ticket || '']
  return haystacks.some(v => v.toLowerCase().includes(q))
}

function matchesFilter(wt, filter) {
  switch (filter) {
    case 'active':
      return wt.phase === 'planned' || wt.phase === 'building'
    case 'review':
      return ['built', 'review-pass', 'review-outdated', 'review-unverified'].includes(wt.phase)
    case 'attention':
      return (
        ['changes', 'review-outdated', 'review-unverified', 'unavailable', 'unknown'].includes(wt.phase) ||
        (typeof wt.testerResult === 'string' && /^(?:FAIL|BLOCKED|unverified)/.test(wt.testerResult))
      )
    case 'all':
    default:
      return true
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    cache: 'no-store'
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const data = await res.json()
      if (data && data.error) msg = data.error
    } catch {
      // Ignore parse failure
    }
    throw new Error(msg)
  }
  return res.json()
}

function setSidebarOpen(open) {
  state.sidebarOpen = Boolean(open)
  dom.sidebar.classList.toggle('is-open', state.sidebarOpen)
  dom.sidebarToggle.setAttribute('aria-expanded', state.sidebarOpen ? 'true' : 'false')
  dom.sidebarBackdrop.hidden = !state.sidebarOpen
}

function setSseStatus(mode, text) {
  dom.ssePill.className = `sse-pill sse-${mode}`
  dom.sseLabel.textContent = text
}

function renderSidebar() {
  const searched = state.worktrees.filter(wt => matchesSearch(wt, state.searchQuery))
  const counts = {
    all: searched.length,
    active: searched.filter(wt => matchesFilter(wt, 'active')).length,
    review: searched.filter(wt => matchesFilter(wt, 'review')).length,
    attention: searched.filter(wt => matchesFilter(wt, 'attention')).length
  }

  dom.countAll.textContent = String(counts.all)
  dom.countActive.textContent = String(counts.active)
  dom.countReview.textContent = String(counts.review)
  dom.countAttention.textContent = String(counts.attention)

  for (const btn of dom.filterButtons) {
    const isActive = btn.dataset.filter === state.activeFilter
    btn.classList.toggle('is-active', isActive)
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false')
  }

  const visible = searched.filter(wt => matchesFilter(wt, state.activeFilter))

  if (visible.length === 0) {
    dom.worktreeList.innerHTML =
      '<div class="sidebar-empty">No worktrees match the current filter.</div>'
    return
  }

  const cardsHtml = visible.map(wt => {
    const selectedClass = wt.id === state.selectedWorktreeId ? ' is-selected' : ''
    const mainBadge = wt.isMain ? '<span class="badge badge-neutral">Main</span>' : ''
    const ticketBadge = wt.ticket
      ? `<span class="badge badge-ticket">${escapeHtml(wt.ticket)}</span>`
      : ''
    const branchLabel = wt.branch
      ? escapeHtml(wt.branch)
      : wt.detached
        ? 'detached HEAD'
        : 'unborn'
    const shaHtml = wt.headShort
      ? `<span class="mono-pill">${escapeHtml(wt.headShort)}</span>`
      : ''
    const phaseBadge = `<span class="badge ${phaseBadgeClass(wt.phase)}">${escapeHtml(wt.phaseLabel)}</span>`
    const reviewBadge = wt.reviewVerdict
      ? `<span class="badge ${verdictBadgeClass(wt.reviewVerdict)}">Review: ${escapeHtml(wt.reviewVerdict)}</span>`
      : ''
    const testerBadge = wt.testerResult
      ? `<span class="badge ${verdictBadgeClass(wt.testerResult)}">Tests: ${escapeHtml(wt.testerResult)}</span>`
      : ''

    return `
      <div role="listitem">
        <button type="button" class="wt-card${selectedClass}" data-wt-id="${escapeHtml(wt.id)}">
          <div class="wt-card-header">
            <div class="wt-card-name-wrap">
              <span class="wt-card-name">${escapeHtml(wt.name)}</span>
              ${mainBadge}
            </div>
            ${ticketBadge}
          </div>
          <div class="wt-card-git">
            <span class="wt-card-branch">${branchLabel}</span>
            ${shaHtml}
          </div>
          <div class="wt-card-badges">
            ${phaseBadge}
            ${reviewBadge}
            ${testerBadge}
          </div>
        </button>
      </div>
    `
  })

  dom.worktreeList.innerHTML = cardsHtml.join('')
}

function renderDetailHeader(wt) {
  if (!wt) {
    dom.detailShell.hidden = true
    dom.detailEmpty.hidden = false
    return
  }
  dom.detailEmpty.hidden = true
  dom.detailShell.hidden = false

  dom.detailWtName.textContent = wt.name
  dom.detailMainBadge.hidden = !wt.isMain
  if (wt.ticket) {
    dom.detailTicketBadge.textContent = wt.ticket
    dom.detailTicketBadge.hidden = false
  } else {
    dom.detailTicketBadge.hidden = true
  }

  dom.detailPhaseBadge.className = `badge ${phaseBadgeClass(wt.phase)}`
  dom.detailPhaseBadge.textContent = wt.phaseLabel

  dom.detailBranch.textContent = wt.branch
    ? wt.branch
    : wt.detached
      ? 'detached HEAD'
      : 'unborn branch'
  dom.detailSha.textContent = wt.headShort || 'no commit'
  dom.detailSha.title = wt.headSha || 'No HEAD commit'
  dom.detailPath.textContent = wt.path

  if (wt.reviewCount > 0) {
    dom.tabCountReviews.textContent = String(wt.reviewCount)
    dom.tabCountReviews.hidden = false
  } else {
    dom.tabCountReviews.hidden = true
  }

  const testTotal = (wt.testReportCount || 0) + (wt.screenshotCount || 0)
  if (testTotal > 0) {
    dom.tabCountTests.textContent = String(testTotal)
    dom.tabCountTests.hidden = false
  } else {
    dom.tabCountTests.hidden = true
  }
}

function updateActiveTabUi() {
  for (const btn of dom.tabButtons) {
    const isActive = btn.dataset.tab === state.activeTab
    btn.classList.toggle('is-active', isActive)
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false')
    btn.setAttribute('tabindex', isActive ? '0' : '-1')
  }
  for (const tabName of TAB_ORDER) {
    dom.panels[tabName].hidden = tabName !== state.activeTab
  }
}

function freshnessText(freshness) {
  if (freshness === 'current') return 'Matches current HEAD'
  if (freshness === 'outdated') return 'Outdated (HEAD moved)'
  if (freshness === 'recorded') return 'Recorded SHA'
  return 'Unverified SHA'
}

async function loadPlanTab(wt, seq) {
  const data = await fetchJson(`/api/worktrees/${encodeURIComponent(wt.id)}/plan`)
  if (seq !== state.detailSeq) return

  if (data.invalid) {
    dom.contents.plan.innerHTML = `
      <div class="alert-banner alert-danger" role="alert">
        ${escapeHtml(data.error || 'Invalid .flow/plan.md rejected.')}
      </div>
    `
    return
  }

  if (!data.exists) {
    dom.contents.plan.innerHTML = `
      <div class="empty-card">
        <h3>No flow plan yet</h3>
        <p>This worktree does not have a <code>.flow/plan.md</code> file yet.</p>
      </div>
    `
    return
  }

  const meta = data.metadata || {}
  const truncBanner = data.truncated
    ? '<div class="alert-banner alert-warn">Plan display truncated at 512 KiB safety limit.</div>'
    : ''
  const assetBaseUrl = `/api/worktrees/${encodeURIComponent(wt.id)}/assets`

  dom.contents.plan.innerHTML = `
    <div class="meta-strip">
      <div class="meta-item">
        <span class="meta-label">Status</span>
        <span class="meta-value">${escapeHtml(meta.status || 'unknown')}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Ticket</span>
        <span class="meta-value">${escapeHtml(meta.ticket || 'none')}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Round</span>
        <span class="meta-value">${meta.round !== null && meta.round !== undefined ? escapeHtml(String(meta.round)) : '0'}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Base branch</span>
        <span class="meta-value">${escapeHtml(meta.baseBranch || '—')}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">HEAD SHA</span>
        <span class="meta-value" title="${escapeHtml(wt.headSha || '')}">${escapeHtml(wt.headShort || '—')}</span>
      </div>
    </div>
    ${truncBanner}
    <article class="doc-card">
      <div class="markdown-body">${renderMarkdown(data.markdown, { assetBaseUrl })}</div>
    </article>
  `
}

async function loadReviewsTab(wt, seq) {
  const listing = await fetchJson(`/api/worktrees/${encodeURIComponent(wt.id)}/reviews`)
  if (seq !== state.detailSeq) return

  if (!listing.rounds || listing.rounds.length === 0) {
    dom.contents.reviews.innerHTML = `
      <div class="empty-card">
        <h3>No review reports</h3>
        <p>No <code>.flow/review-r&lt;n&gt;.md</code> reports have been published for this worktree yet.</p>
      </div>
    `
    return
  }

  const savedSelection = state.selectedReviewByWt.get(wt.id)
  const validSaved = savedSelection && listing.rounds.some(r => r.name === savedSelection.name)
  let chosenName
  if (!validSaved || savedSelection.wasLatest) {
    chosenName = listing.latest || listing.rounds[0].name
  } else {
    chosenName = savedSelection.name
  }
  state.selectedReviewByWt.set(wt.id, {
    name: chosenName,
    wasLatest: chosenName === listing.latest
  })

  let reportHtml = ''
  let reportMeta = listing.rounds.find(r => r.name === chosenName) || listing.rounds[0]
  try {
    const detail = await fetchJson(
      `/api/worktrees/${encodeURIComponent(wt.id)}/reviews/${encodeURIComponent(chosenName)}`
    )
    if (seq !== state.detailSeq) return
    reportMeta = detail
    const truncBanner = detail.truncated
      ? '<div class="alert-banner alert-warn">Review report display truncated at 512 KiB.</div>'
      : ''
    const assetBaseUrl = `/api/worktrees/${encodeURIComponent(wt.id)}/assets`
    reportHtml = `
      ${truncBanner}
      <article class="doc-card">
        <div class="markdown-body">${renderMarkdown(detail.markdown, { assetBaseUrl })}</div>
      </article>
    `
  } catch (err) {
    if (seq !== state.detailSeq) return
    reportHtml = `<div class="alert-banner alert-danger" role="alert">${escapeHtml(err.message)}</div>`
  }

  const pillsHtml = listing.rounds.map(r => {
    const label = r.round > 0 ? `Round ${r.round}` : 'Legacy (review.md)'
    const activeClass = r.name === chosenName ? ' is-active' : ''
    const latestTag = r.isLatest ? ' · Latest' : ''
    return `
      <button type="button" class="round-pill${activeClass}" data-review-name="${escapeHtml(r.name)}">
        <span>${escapeHtml(label + latestTag)}</span>
      </button>
    `
  }).join('')

  const shaShort = reportMeta.reviewedSha ? reportMeta.reviewedSha.slice(0, 12) : 'missing'
  const typeBadge = reportMeta.reviewType
    ? `<span class="badge badge-neutral">${escapeHtml(reportMeta.reviewType)}</span>`
    : ''

  dom.contents.reviews.innerHTML = `
    <div class="selector-bar">
      <div class="pill-selector" role="group" aria-label="Select review round">
        ${pillsHtml}
      </div>
      <div class="evidence-summary">
        <span class="badge ${verdictBadgeClass(reportMeta.verdict)}">${escapeHtml(reportMeta.verdict)}</span>
        ${typeBadge}
        <span class="mono-pill" title="${escapeHtml(reportMeta.reviewedSha || '')}">SHA: ${escapeHtml(shaShort)}</span>
        <span>${escapeHtml(freshnessText(reportMeta.freshness))}</span>
      </div>
    </div>
    ${reportHtml}
  `
}

async function loadTestsTab(wt, seq) {
  const listing = await fetchJson(`/api/worktrees/${encodeURIComponent(wt.id)}/tests`)
  if (seq !== state.detailSeq) return

  const reports = listing.reports || []
  const images = listing.images || []
  const assetBaseUrl = `/api/worktrees/${encodeURIComponent(wt.id)}/assets`

  let reportSectionHtml = ''
  if (reports.length === 0) {
    reportSectionHtml = `
      <div class="empty-card">
        <h3>No test reports</h3>
        <p>No <code>.flow/test-report-&lt;n&gt;.md</code> files exist for this worktree yet.</p>
      </div>
    `
  } else {
    const saved = state.selectedTestByWt.get(wt.id)
    const validSaved = saved && reports.some(r => r.name === saved.name)
    const chosenName = (!validSaved || saved.wasLatest)
      ? (listing.latest || reports[0].name)
      : saved.name
    state.selectedTestByWt.set(wt.id, {
      name: chosenName,
      wasLatest: chosenName === listing.latest
    })

    let reportBodyHtml = ''
    let reportMeta = reports.find(r => r.name === chosenName) || reports[0]
    try {
      const detail = await fetchJson(
        `/api/worktrees/${encodeURIComponent(wt.id)}/tests/${encodeURIComponent(chosenName)}`
      )
      if (seq !== state.detailSeq) return
      reportMeta = detail
      const truncBanner = detail.truncated
        ? '<div class="alert-banner alert-warn">Test report display truncated at 512 KiB.</div>'
        : ''
      reportBodyHtml = `
        ${truncBanner}
        <article class="doc-card">
          <div class="markdown-body">${renderMarkdown(detail.markdown, { assetBaseUrl })}</div>
        </article>
      `
    } catch (err) {
      if (seq !== state.detailSeq) return
      reportBodyHtml = `<div class="alert-banner alert-danger" role="alert">${escapeHtml(err.message)}</div>`
    }

    const pillsHtml = reports.map(r => {
      const activeClass = r.name === chosenName ? ' is-active' : ''
      const latestTag = r.isLatest ? ' · Latest' : ''
      return `
        <button type="button" class="round-pill${activeClass}" data-test-name="${escapeHtml(r.name)}">
          <span>Report #${escapeHtml(String(r.number))}${escapeHtml(latestTag)}</span>
        </button>
      `
    }).join('')

    const shaShort = reportMeta.testedSha ? reportMeta.testedSha.slice(0, 12) : 'missing'
    reportSectionHtml = `
      <div class="selector-bar">
        <div class="pill-selector" role="group" aria-label="Select test report">
          ${pillsHtml}
        </div>
        <div class="evidence-summary">
          <span class="badge ${verdictBadgeClass(reportMeta.result)}">${escapeHtml(reportMeta.result)}</span>
          <span class="mono-pill" title="${escapeHtml(reportMeta.testedSha || '')}">SHA: ${escapeHtml(shaShort)}</span>
          <span>${escapeHtml(freshnessText(reportMeta.freshness))}</span>
        </div>
      </div>
      ${reportBodyHtml}
    `
  }

  let gallerySectionHtml = ''
  if (images.length === 0) {
    gallerySectionHtml = `
      <section class="section-card">
        <h3 class="section-heading">
          <span>Screenshots (.flow/test/)</span>
          <span class="badge badge-neutral">0</span>
        </h3>
        <p class="wt-path">No raster screenshots found in <code>.flow/test/</code>.</p>
      </section>
    `
  } else {
    const itemsHtml = images.map((img, index) => `
      <button
        type="button"
        class="gallery-item"
        data-gallery-index="${index}"
        aria-label="Open screenshot ${escapeHtml(img.relPath)}"
      >
        <div class="gallery-thumb-wrap">
          <img class="gallery-thumb" src="${escapeHtml(img.url)}" alt="${escapeHtml(img.relPath)}" loading="lazy">
        </div>
        <div class="gallery-meta">
          <span class="gallery-name" title="${escapeHtml(img.relPath)}">${escapeHtml(img.relPath)}</span>
          <span class="gallery-size">${escapeHtml(formatBytes(img.size))}</span>
        </div>
      </button>
    `).join('')

    gallerySectionHtml = `
      <section class="section-card">
        <h3 class="section-heading">
          <span>Screenshots (.flow/test/)</span>
          <span class="badge badge-info">${images.length}</span>
        </h3>
        <div class="gallery-grid">
          ${itemsHtml}
        </div>
      </section>
    `
  }

  dom.contents.tests.innerHTML = `${reportSectionHtml}\n${gallerySectionHtml}`
  dom.contents.tests._galleryImages = images

  if (state.lightbox.open) {
    state.lightbox.images = images
    if (images.length === 0) {
      closeLightbox()
    } else {
      if (state.lightbox.index >= images.length) state.lightbox.index = images.length - 1
      renderLightboxSlide()
    }
  }
}

async function loadConfigTab(wt, seq) {
  const cfg = await fetchJson(`/api/worktrees/${encodeURIComponent(wt.id)}/config`)
  if (seq !== state.detailSeq) return

  const roles = cfg.roles || []
  const errored = roles.filter(r => r.error)

  const errorBanner = errored.length > 0
    ? `
      <div class="alert-banner alert-danger" role="alert">
        <strong>Invalid role configuration override${errored.length > 1 ? 's' : ''}:</strong>
        <ul class="config-error-list">
          ${errored.map(r => `<li><strong>${escapeHtml(r.role)}</strong> (${escapeHtml(r.sourceDetail)}): ${escapeHtml(r.error)}</li>`).join('')}
        </ul>
      </div>
    `
    : ''

  const rowsHtml = roles.map(r => {
    const sourceBadgeClass = r.error
      ? 'badge-danger'
      : r.source === 'models.conf'
        ? 'badge-neutral'
        : 'badge-info'
    return `
      <tr>
        <td class="role-name">${escapeHtml(r.role)}</td>
        <td>${r.agent ? `<span class="badge badge-neutral">${escapeHtml(r.agent)}</span>` : '—'}</td>
        <td>${r.cliBin ? `<code class="md-code">${escapeHtml(r.cliBin)}</code>` : '—'}</td>
        <td>${r.model ? `<code class="md-code">${escapeHtml(r.model)}</code>` : '—'}</td>
        <td>${r.effort ? `<span class="badge badge-planned">${escapeHtml(r.effort)}</span>` : '—'}</td>
        <td><span class="badge ${sourceBadgeClass}">${escapeHtml(r.sourceDetail)}</span></td>
      </tr>
    `
  }).join('')

  dom.contents.config.innerHTML = `
    ${errorBanner}
    <div class="selector-bar">
      <span class="evidence-summary">Default config file: <code class="md-code">${escapeHtml(cfg.modelsConfPath || '')}</code></span>
      <span class="evidence-summary">Precedence: <code>MERGECRAFT_&lt;ROLE&gt;</code> &gt; <code>git config</code> &gt; <code>models.conf</code></span>
    </div>
    <div class="config-table-wrap">
      <table class="config-table">
        <thead>
          <tr>
            <th>Role</th>
            <th>Agent</th>
            <th>CLI Binary</th>
            <th>Model</th>
            <th>Effort</th>
            <th>Source</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>
  `
}

async function loadActiveTabDetail() {
  const wt = state.worktrees.find(w => w.id === state.selectedWorktreeId) || null
  renderDetailHeader(wt)
  updateActiveTabUi()
  if (!wt) return

  const seq = ++state.detailSeq
  try {
    dom.globalError.hidden = true
    if (state.activeTab === 'plan') {
      await loadPlanTab(wt, seq)
    } else if (state.activeTab === 'reviews') {
      await loadReviewsTab(wt, seq)
    } else if (state.activeTab === 'tests') {
      await loadTestsTab(wt, seq)
    } else if (state.activeTab === 'config') {
      await loadConfigTab(wt, seq)
    }
  } catch (err) {
    if (seq !== state.detailSeq) return
    dom.globalError.textContent = `Failed to load ${state.activeTab}: ${err.message}`
    dom.globalError.hidden = false
  }
}

async function refreshDashboard() {
  if (state.refreshPromise) return state.refreshPromise
  dom.refreshBtn.classList.add('is-busy')
  state.refreshPromise = (async () => {
    try {
      const payload = await fetchJson('/api/worktrees')
      state.repo = payload.repo
      state.worktrees = payload.worktrees || []
      dom.repoName.textContent = payload.repo?.name || 'Repository'
      dom.repoName.title = payload.repo?.root || ''

      const stillExists = state.worktrees.some(wt => wt.id === state.selectedWorktreeId)
      if (!stillExists) {
        const preferred =
          state.worktrees.find(wt => !wt.isMain && wt.hasFlow) ||
          state.worktrees.find(wt => wt.hasFlow) ||
          state.worktrees[0] ||
          null
        state.selectedWorktreeId = preferred ? preferred.id : null
      }

      renderSidebar()
      await loadActiveTabDetail()
    } catch (err) {
      dom.globalError.textContent = `Could not refresh worktrees: ${err.message}`
      dom.globalError.hidden = false
    } finally {
      dom.refreshBtn.classList.remove('is-busy')
      state.refreshPromise = null
    }
  })()
  return state.refreshPromise
}

/* Lightbox Modal */
function openLightbox(images, index, opener) {
  if (!images || images.length === 0) return
  state.lightbox.open = true
  state.lightbox.images = images
  state.lightbox.index = Math.max(0, Math.min(index, images.length - 1))
  state.lightbox.opener = opener || null
  dom.lightbox.hidden = false
  renderLightboxSlide()
  dom.lightboxClose.focus()
}

function renderLightboxSlide() {
  const { images, index } = state.lightbox
  const item = images[index]
  if (!item) return
  dom.lightboxImg.src = item.url
  dom.lightboxImg.alt = item.relPath
  dom.lightboxCaption.textContent = item.relPath
  dom.lightboxCounter.textContent = `${index + 1} / ${images.length}`
  const single = images.length <= 1
  dom.lightboxPrev.disabled = single
  dom.lightboxNext.disabled = single
}

function stepLightbox(delta) {
  const total = state.lightbox.images.length
  if (total <= 1) return
  state.lightbox.index = (state.lightbox.index + delta + total) % total
  renderLightboxSlide()
}

function closeLightbox() {
  if (!state.lightbox.open) return
  state.lightbox.open = false
  dom.lightbox.hidden = true
  dom.lightboxImg.removeAttribute('src')
  const opener = state.lightbox.opener
  state.lightbox.opener = null
  if (opener && document.contains(opener)) {
    opener.focus()
  }
}

function trapLightboxFocus(event) {
  if (!state.lightbox.open || event.key !== 'Tab') return
  const focusables = [dom.lightboxPrev, dom.lightboxNext, dom.lightboxClose].filter(btn => !btn.disabled)
  if (focusables.length === 0) return
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

/* SSE Stream */
function connectSse() {
  let es
  try {
    es = new EventSource('/api/events')
  } catch {
    setSseStatus('offline', 'Offline')
    return
  }

  let sseDebounce = null
  const scheduleRefresh = () => {
    if (sseDebounce) clearTimeout(sseDebounce)
    sseDebounce = setTimeout(() => {
      sseDebounce = null
      refreshDashboard()
    }, 80)
  }

  es.addEventListener('open', () => {
    setSseStatus('live', 'Live')
  })

  es.addEventListener('ready', () => {
    setSseStatus('live', 'Live')
  })

  es.addEventListener('change', () => {
    setSseStatus('live', 'Live')
    scheduleRefresh()
  })

  es.addEventListener('error', () => {
    if (es.readyState === EventSource.CLOSED) {
      setSseStatus('offline', 'Offline')
    } else {
      setSseStatus('reconnecting', 'Reconnecting')
    }
  })
}

/* Event Listeners */
dom.themeToggle.addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
  applyTheme(current === 'dark' ? 'light' : 'dark', true)
})

dom.refreshBtn.addEventListener('click', () => {
  refreshDashboard()
})

dom.sidebarToggle.addEventListener('click', () => {
  setSidebarOpen(!state.sidebarOpen)
})

dom.sidebarBackdrop.addEventListener('click', () => {
  setSidebarOpen(false)
})

for (const btn of dom.filterButtons) {
  btn.addEventListener('click', () => {
    state.activeFilter = btn.dataset.filter || 'all'
    renderSidebar()
  })
}

dom.searchInput.addEventListener('input', () => {
  state.searchQuery = dom.searchInput.value.trim()
  dom.searchClear.hidden = state.searchInput.value.length === 0
  renderSidebar()
})

dom.searchClear.addEventListener('click', () => {
  dom.searchInput.value = ''
  state.searchQuery = ''
  dom.searchClear.hidden = true
  renderSidebar()
  dom.searchInput.focus()
})

dom.worktreeList.addEventListener('click', event => {
  const card = event.target.closest('[data-wt-id]')
  if (!card) return
  const nextId = card.getAttribute('data-wt-id')
  if (!nextId) return
  state.selectedWorktreeId = nextId
  setSidebarOpen(false)
  renderSidebar()
  loadActiveTabDetail()
})

for (const btn of dom.tabButtons) {
  btn.addEventListener('click', () => {
    const nextTab = btn.dataset.tab
    if (!nextTab || nextTab === state.activeTab) return
    state.activeTab = nextTab
    loadActiveTabDetail()
  })

  btn.addEventListener('keydown', event => {
    const idx = TAB_ORDER.indexOf(state.activeTab)
    let nextIdx = -1
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = TAB_ORDER.length - 1
    if (nextIdx !== -1) {
      event.preventDefault()
      state.activeTab = TAB_ORDER[nextIdx]
      loadActiveTabDetail()
      dom.tabButtons[nextIdx].focus()
    }
  })
}

dom.contents.reviews.addEventListener('click', event => {
  const pill = event.target.closest('[data-review-name]')
  if (!pill || !state.selectedWorktreeId) return
  const chosen = pill.getAttribute('data-review-name')
  if (!chosen) return
  state.selectedReviewByWt.set(state.selectedWorktreeId, {
    name: chosen,
    wasLatest: false
  })
  loadActiveTabDetail()
})

dom.contents.tests.addEventListener('click', event => {
  const reportPill = event.target.closest('[data-test-name]')
  if (reportPill && state.selectedWorktreeId) {
    const chosen = reportPill.getAttribute('data-test-name')
    if (chosen) {
      state.selectedTestByWt.set(state.selectedWorktreeId, {
        name: chosen,
        wasLatest: false
      })
      loadActiveTabDetail()
    }
    return
  }

  const galleryBtn = event.target.closest('[data-gallery-index]')
  if (galleryBtn) {
    const idx = Number.parseInt(galleryBtn.getAttribute('data-gallery-index') || '0', 10)
    const images = dom.contents.tests._galleryImages || []
    openLightbox(images, idx, galleryBtn)
  }
})

dom.lightboxClose.addEventListener('click', closeLightbox)
dom.lightboxBackdrop.addEventListener('click', closeLightbox)
dom.lightboxPrev.addEventListener('click', () => stepLightbox(-1))
dom.lightboxNext.addEventListener('click', () => stepLightbox(1))

document.addEventListener('keydown', event => {
  if (state.lightbox.open) {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeLightbox()
      return
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      stepLightbox(-1)
      return
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      stepLightbox(1)
      return
    }
    trapLightboxFocus(event)
    return
  }

  if (event.key === 'Escape' && state.sidebarOpen) {
    setSidebarOpen(false)
    dom.sidebarToggle.focus()
  }
})

/* Boot */
initTheme()
refreshDashboard()
connectSse()
