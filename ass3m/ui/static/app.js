import { escapeHtml, renderMarkdown } from './markdown.js'

const THEME_STORAGE_KEY = 'ass3m-ui-theme'
const SECTION_NAMES = new Set(['worktrees', 'models', 'guides', 'doctor'])
const pageReads = new AbortController()
const TAB_ORDER = ['plan', 'reviews', 'tests', 'config']
const AGENT_OPTIONS = ['claude', 'codex', 'antigravity']
const EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'minimal', 'max', 'none']

const ROLE_NAMES = new Map([
  ['lead', 'Tech Lead'],
  ['builder', 'Builder'],
  ['tester', 'QA Tester'],
  ['reviewer', 'Code Reviewer']
])
const REVIEW_TYPE_NAMES = new Map([
  ['Lead', ROLE_NAMES.get('lead')],
  ['Reviewer', ROLE_NAMES.get('reviewer')]
])

function roleName(role) {
  return ROLE_NAMES.get(role) ?? role
}

const CSRF_TOKEN = document.querySelector('meta[name="mc-csrf"]')?.getAttribute('content') || ''

const state = {
  repo: null,
  repos: new Map(),
  leaving: false,
  repoReady: false,
  refreshQueued: false,
  disconnectStream: null,
  worktrees: [],
  selectedWorktreeId: null,
  activeSection: 'worktrees',
  activeFilter: 'all',
  searchQuery: '',
  activeTab: 'plan',
  selectedReviewByWt: new Map(),
  selectedTestByWt: new Map(),

  modelsEditor: {
    scope: 'worktree',
    targetWorktreeId: null,
    configData: null,
    drafts: new Map(), // role -> { agent, model, effort }
    busy: false,
    loading: false,
    saved: null,
    mobileRole: 'builder'
  },

  guides: {
    list: [],
    selectedName: null,
    loadedName: null
  },

  doctor: {
    data: null,
    pendingDeleteBranch: null,
    modalOpener: null,
    busy: false
  },

  lightbox: {
    open: false,
    images: [],
    index: 0,
    opener: null
  },

  refreshPromise: null,
  detailSeq: 0,
  modelsSeq: 0,
  guidesSeq: 0,
  doctorSeq: 0
}

const dom = {
  worktreeBack: document.getElementById('back-to-worktrees'),
  viewName: document.getElementById('current-view'),
  navButtons: [...document.querySelectorAll('[data-nav-section]')],
  repoName: document.getElementById('repo-name'),
  repoPicker: document.getElementById('repo-picker'),
  layout: document.getElementById('console-layout'),
  unavailable: document.getElementById('repo-unavailable'),
  unavailableMessage: document.getElementById('repo-unavailable-message'),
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

  sections: {
    worktrees: document.getElementById('section-worktrees'),
    models: document.getElementById('section-models'),
    guides: document.getElementById('section-guides'),
    doctor: document.getElementById('section-doctor')
  },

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

  mobileScope: document.getElementById('mobile-scope'),
  mobileRole: document.getElementById('mobile-role'),
  modelsDiff: document.getElementById('models-diff'),
  modelsUnavailableDrafts: document.getElementById('models-unavailable-drafts'),
  scopeButtons: [...document.querySelectorAll('[data-config-scope]')],
  modelsWtPickerWrap: document.getElementById('models-wt-picker-wrap'),
  modelsWtSelect: document.getElementById('models-wt-select'),
  scopeTargetPath: document.getElementById('scope-target-path'),
  scopeDescription: document.getElementById('scope-description'),
  leadPolicyBanner: document.getElementById('lead-policy-banner'),
  modelsFeedback: document.getElementById('models-feedback'),
  modelsTableContainer: document.getElementById('models-table-container'),
  previewStatusBadge: document.getElementById('preview-status-badge'),
  modelsPreviewCode: document.getElementById('models-preview-code'),
  modelsDiscardBtn: document.getElementById('models-discard-btn'),
  modelsSaveBtn: document.getElementById('models-save-btn'),
  modelsSaveTarget: document.getElementById('models-save-target'),

  guideSearch: document.getElementById('guide-search'),
  guideSelect: document.getElementById('guide-select'),
  guidesNav: document.getElementById('guides-nav'),
  guidesReader: document.getElementById('guides-reader'),

  doctorRunBtn: document.getElementById('doctor-run-btn'),
  doctorCards: document.getElementById('doctor-cards'),
  mergedBranchesCount: document.getElementById('merged-branches-count'),
  hygieneFeedback: document.getElementById('hygiene-feedback'),
  mergedBranchesContainer: document.getElementById('merged-branches-container'),

  lightbox: document.getElementById('lightbox'),
  lightboxBackdrop: document.getElementById('lightbox-backdrop'),
  lightboxCaption: document.getElementById('lightbox-caption'),
  lightboxCounter: document.getElementById('lightbox-counter'),
  lightboxImg: document.getElementById('lightbox-img'),
  lightboxPrev: document.getElementById('lightbox-prev'),
  lightboxNext: document.getElementById('lightbox-next'),
  lightboxClose: document.getElementById('lightbox-close'),

  branchModal: document.getElementById('branch-modal'),
  branchModalBackdrop: document.getElementById('branch-modal-backdrop'),
  branchModalCmd: document.getElementById('branch-modal-cmd'),
  branchModalCancel: document.getElementById('branch-modal-cancel'),
  branchModalConfirm: document.getElementById('branch-modal-confirm')
}

function initTheme() {
  let saved = null
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === null) {
      const prior = localStorage.getItem('mergecraft-ui-theme')
      if (prior === 'light' || prior === 'dark') {
        saved = prior
        localStorage.setItem(THEME_STORAGE_KEY, saved)
        localStorage.removeItem('mergecraft-ui-theme')
      }
    }
  } catch {
    // Storage may be unavailable or read-only.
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
      // Ignore storage quota restrictions
    }
  }
}

function phaseBadgeClass(phase) {
  switch (phase) {
    case 'review-pass':
      return 'badge-success'
    case 'built':
    case 'building':
      return 'badge-info'
    case 'planned':
      return 'badge-planned'
    case 'changes':
    case 'unavailable':
      return 'badge-danger'
    case 'review-outdated':
    case 'review-unverified':
    case 'unknown':
      return 'badge-warn'
    default:
      return 'badge-neutral'
  }
}

function verdictBadgeClass(verdict) {
  if (!verdict) return 'badge-neutral'
  if (verdict === 'PASS') return 'badge-success'
  if (verdict === 'CHANGES' || verdict.startsWith('FAIL')) return 'badge-danger'
  if (verdict.startsWith('BLOCKED')) return 'badge-warn'
  return 'badge-warn'
}

function sourceBadgeClass(source, hasError) {
  if (hasError) return 'badge-danger'
  if (source === 'env') return 'badge-planned'
  if (source && source.startsWith('git:')) return 'badge-info'
  return 'badge-neutral'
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

function scopedApi(path) {
  return `/api/repos/${state.repo.id}${path}`
}

function fetchRepoJson(path) {
  return fetchJson(scopedApi(path))
}

function repoDestination() {
  return `${state.repo.label} · ${state.repo.root}`
}

function updatePickerState() {
  dom.repoPicker.disabled = state.leaving || state.modelsEditor.busy || state.doctor.busy || state.repos.size === 0
}

function renderEvidence(markdown, assetBaseUrl) {
  const rendered = document.createElement('template')
  rendered.innerHTML = renderMarkdown(markdown, { assetBaseUrl })
  for (const el of rendered.content.querySelectorAll('a[href], img[src]')) {
    const attr = el.tagName === 'A' ? 'href' : 'src'
    const path = el.getAttribute(attr)
    const asset = /^\/api(?:\/repos\/[a-f0-9]{32})?\/(worktrees\/[^/]+\/assets\/.+)$/.exec(path)
    if (asset) el.setAttribute(attr, scopedApi('/' + asset[1]))
  }
  return rendered.innerHTML
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal: pageReads.signal
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const data = await res.json()
      if (data && data.error) msg = data.error
    } catch {
      // Ignore parse failure
    }
    throw Object.assign(new Error(msg), { status: res.status })
  }
  return res.json()
}

async function mutateJson(path, method, payload) {
  if (!state.repoReady || state.leaving) throw new Error('Repository is unavailable.')
  const res = await fetch(scopedApi(path), {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Ass3m-Token': CSRF_TOKEN
    },
    body: JSON.stringify(payload)
  })
  if (!res.ok) {
    const isJson = res.headers.get('content-type')?.includes('application/json')
    const message = isJson ? (await res.json()).error : await res.text()
    throw Object.assign(new Error(message || `HTTP ${res.status}`), { status: res.status })
  }
  return res.json()

}

function setMobileDetail(open) {
  dom.sections.worktrees.classList.toggle('is-detail', open)
}

function setSseStatus(mode, text) {
  dom.ssePill.className = `sse-pill sse-${mode}`
  dom.sseLabel.textContent = text
}

function setFeedbackBanner(el, tone, message) {
  if (!message) {
    el.hidden = true
    el.textContent = ''
    return
  }
  el.className = `alert-banner alert-${tone}`
  el.textContent = message
  el.hidden = false
}

/* Top-Level Section Navigation */
function switchSection(sectionName, load = true) {
  if (!SECTION_NAMES.has(sectionName) || state.leaving) return
  const changed = state.activeSection !== sectionName
  state.activeSection = sectionName
  if (changed) document.getElementById('main-stage').scrollTop = 0

  for (const [key, sectionEl] of Object.entries(dom.sections)) {
    sectionEl.hidden = key !== sectionName
  }

  for (const btn of dom.navButtons) {
    const isActive = btn.dataset.navSection === sectionName
    btn.classList.toggle('is-active', isActive)
    if (isActive) btn.setAttribute('aria-current', 'page')
    else btn.removeAttribute('aria-current')
  }

  dom.viewName.textContent = dom.navButtons.find(btn => btn.dataset.navSection === sectionName)
    .querySelector('.rail-label').textContent
  dom.globalError.hidden = true
  if (sectionName === 'worktrees') setMobileDetail(false)
  if (!load || !state.repoReady) return

  if (sectionName === 'worktrees') {
    loadActiveTabDetail()
  } else if (sectionName === 'models') {
    if (!state.modelsEditor.targetWorktreeId) {
      state.modelsEditor.targetWorktreeId = state.selectedWorktreeId || state.worktrees[0]?.id || null
    }
    loadModelsSection()
  } else if (sectionName === 'guides') {
    loadGuidesSection()
  } else if (sectionName === 'doctor') {
    loadDoctorSection()
  }
}

/* Worktrees Sidebar & Detail */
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

  document.getElementById('worktrees-shown').textContent = `Showing ${visible.length} of ${state.worktrees.length}`
  const focusedId = document.activeElement?.dataset.wtId
  dom.worktreeList.innerHTML = visible.map(wt => {
    const selected = wt.id === state.selectedWorktreeId
    const branch = wt.branch || (wt.detached ? 'detached HEAD' : 'unborn')
    const phase = wt.isMain && !wt.hasFlow
      ? '<span class="badge badge-neutral">Main</span>'
      : `<span class="badge status-badge ${phaseBadgeClass(wt.phase)}">${escapeHtml(wt.phaseLabel)}</span>`
    const testLabel = { PASS: 'Tests passed', FAIL: 'Tests failed', BLOCKED: 'Tests blocked' }[wt.testerResult]
      || wt.testerResult
    const result = wt.testerResult
      ? `<span class="badge status-badge ${verdictBadgeClass(wt.testerResult)}">${escapeHtml(testLabel)}</span>`
      : wt.reviewVerdict
        ? `<span class="badge ${verdictBadgeClass(wt.reviewVerdict)}">Review: ${escapeHtml(wt.reviewVerdict)}</span>`
        : `<span class="check-placeholder">${wt.hasFlow ? 'Pending' : '—'}</span>`
    const hasProblem = Boolean(wt.testerResult && /^(?:FAIL|BLOCKED|unverified)/.test(wt.testerResult))
    return `
      <div role="listitem">
        <button type="button" class="wt-card${selected ? ' is-selected' : ''}"
          data-wt-id="${wt.id}" aria-pressed="${selected}">
          <span class="wt-card-identity">
            <span class="wt-card-name">${escapeHtml(wt.name)}</span>
            <code class="wt-card-branch">${escapeHtml(branch)}</code>
          </span>
          <code class="wt-card-ticket${wt.ticket ? '' : ' is-empty'}">${escapeHtml(wt.ticket || '—')}</code>
          <span class="wt-card-phase${hasProblem ? ' is-secondary' : ''}">${phase}</span>
          <span class="wt-card-check${hasProblem ? ' is-primary' : ''}">${result}</span>
          <code class="wt-card-head">${escapeHtml(wt.headShort || '—')}</code>
        </button>
      </div>`
  }).join('') || '<p class="sidebar-empty">No worktrees match the current filter.</p>'
  if (focusedId) dom.worktreeList.querySelector(`[data-wt-id="${focusedId}"]`)?.focus({ preventScroll: true })
}

function renderWorktreeStatus() {
  const { worktrees, repo } = state
  document.getElementById('worktrees-subtitle').textContent =
    `${worktrees.length} local worktree${worktrees.length === 1 ? '' : 's'} across ${repo.label}`
  const counts = {
    total: worktrees.length,
    planned: worktrees.filter(wt => wt.phase === 'planned').length,
    attention: worktrees.filter(wt => wt.needsAttention).length,
    reviewed: worktrees.filter(wt => wt.phase === 'review-pass').length
  }
  for (const [key, count] of Object.entries(counts)) {
    document.getElementById(`status-${key}`).textContent = count
  }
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

  dom.detailPhaseBadge.className = `badge status-badge ${phaseBadgeClass(wt.phase)}`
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
  const data = await fetchRepoJson(`/worktrees/${encodeURIComponent(wt.id)}/plan`)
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
  const assetBaseUrl = scopedApi(`/worktrees/${encodeURIComponent(wt.id)}/assets`)

  const boundary = data.markdown.search(/^## /m)
  const header = (boundary === -1 ? data.markdown : data.markdown.slice(0, boundary))
    .replace(/^(?:Status|Ticket|Base branch|Base SHA|Dispatch|Round|Last reviewed SHA|Review path):.*$/gmi, '')
  const content = header + (boundary === -1 ? '' : data.markdown.slice(boundary))
  dom.contents.plan.innerHTML = `
    ${truncBanner}
    <article class="doc-card">
      <code class="document-path">.flow/plan.md</code>
      <div class="markdown-body">${renderEvidence(content, assetBaseUrl)}</div>
      <footer class="inspector-foot">
        <code>Base &nbsp;${escapeHtml(meta.baseBranch || '—')}</code>
        <code>Round &nbsp;${escapeHtml(String(meta.round ?? '—'))}</code>
        <code title="${escapeHtml(wt.headSha || '')}">HEAD &nbsp;${escapeHtml(wt.headShort || '—')}</code>
      </footer>
    </article>
  `

}

async function loadReviewsTab(wt, seq) {
  const listing = await fetchRepoJson(`/worktrees/${encodeURIComponent(wt.id)}/reviews`)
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
  const chosenName = (!validSaved || savedSelection.wasLatest)
    ? (listing.latest || listing.rounds[0].name)
    : savedSelection.name

  state.selectedReviewByWt.set(wt.id, {
    name: chosenName,
    wasLatest: chosenName === listing.latest
  })

  let reportHtml = ''
  let reportMeta = listing.rounds.find(r => r.name === chosenName) || listing.rounds[0]
  try {
    const detail = await fetchRepoJson(
      `/worktrees/${encodeURIComponent(wt.id)}/reviews/${encodeURIComponent(chosenName)}`
    )
    if (seq !== state.detailSeq) return
    reportMeta = detail
    const truncBanner = detail.truncated
      ? '<div class="alert-banner alert-warn">Review report display truncated at 512 KiB.</div>'
      : ''
    const assetBaseUrl = scopedApi(`/worktrees/${encodeURIComponent(wt.id)}/assets`)
    reportHtml = `
      ${truncBanner}
      <article class="doc-card">
        <div class="markdown-body">${renderEvidence(detail.markdown, assetBaseUrl)}</div>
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
    ? `<span class="badge badge-neutral">${escapeHtml(REVIEW_TYPE_NAMES.get(reportMeta.reviewType) ?? reportMeta.reviewType)}</span>`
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
  const listing = await fetchRepoJson(`/worktrees/${encodeURIComponent(wt.id)}/tests`)
  if (seq !== state.detailSeq) return

  const reports = listing.reports || []
  const images = listing.images || []
  const assetBaseUrl = scopedApi(`/worktrees/${encodeURIComponent(wt.id)}/assets`)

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
    try {
      const detail = await fetchRepoJson(
        `/worktrees/${encodeURIComponent(wt.id)}/tests/${encodeURIComponent(chosenName)}`
      )
      if (seq !== state.detailSeq) return
      const truncBanner = detail.truncated
        ? '<div class="alert-banner alert-warn">Test report display truncated at 512 KiB.</div>'
        : ''
      const boundary = detail.markdown.search(/^ {0,3}##(?:[ \t]|$)/m)
      const header = (boundary === -1 ? detail.markdown : detail.markdown.slice(0, boundary))
        .replace(/^(?:Result|Tested SHA):.*$/gmi, '').trim()
      const body = boundary === -1 ? '' : detail.markdown.slice(boundary)
      const failure = /^(?:FAIL|BLOCKED)/.test(detail.result)
      reportBodyHtml = `
        ${truncBanner}
        <article class="doc-card">
          <code class="document-path">.flow/${escapeHtml(chosenName)}</code>
          <div class="markdown-body">${renderEvidence(header, assetBaseUrl)}</div>
          <div class="${failure ? 'alert-banner alert-danger report-failure' : 'report-evidence'}">
            ${failure ? `<strong>${escapeHtml(detail.result.startsWith('FAIL') ? 'Tests failed' : 'Tests blocked')}</strong>`
              : `<span class="badge ${verdictBadgeClass(detail.result)}">${escapeHtml(detail.result)}</span>`}
            <div class="markdown-body">${renderEvidence(body, assetBaseUrl)}</div>
          </div>
          ${images.length ? '<a class="toolbar-btn evidence-link" href="#test-screenshots">Open test evidence</a>' : ''}
          <footer class="inspector-foot">
            <code>Tested SHA &nbsp;${escapeHtml(detail.testedSha?.slice(0, 12) || '—')}</code>
            <span>${escapeHtml(freshnessText(detail.freshness))}</span>
          </footer>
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

    reportSectionHtml = `
      ${reports.length > 1 ? `<div class="pill-selector" role="group" aria-label="Select test report">${pillsHtml}</div>` : ''}
      ${reportBodyHtml}
    `

  }

  let gallerySectionHtml = ''
  if (images.length === 0) {
    gallerySectionHtml = `
      <section id="test-screenshots" class="section-card">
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
      <section id="test-screenshots" class="section-card">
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
  const cfg = await fetchRepoJson(`/worktrees/${encodeURIComponent(wt.id)}/config`)
  if (seq !== state.detailSeq) return

  const roles = cfg.roles || []
  const errored = roles.filter(r => r.error)

  const errorBanner = errored.length > 0
    ? `
      <div class="alert-banner alert-danger" role="alert">
        <strong>Invalid role configuration override${errored.length > 1 ? 's' : ''}:</strong>
        <ul class="config-error-list">
          ${errored.map(r => `<li><strong>${escapeHtml(roleName(r.role))}</strong> (${escapeHtml(r.sourceDetail)}): ${escapeHtml(r.error)}</li>`).join('')}
        </ul>
      </div>
    `
    : ''

  const rowsHtml = roles.map(r => {
    const badgeCls = sourceBadgeClass(r.source, Boolean(r.error))
    return `
      <tr>
        <td class="role-name">${escapeHtml(roleName(r.role))}</td>
        <td>${r.agent ? `<span class="badge badge-neutral">${escapeHtml(r.agent)}</span>` : '—'}</td>
        <td>${r.cliBin ? `<code class="md-code">${escapeHtml(r.cliBin)}</code>` : '—'}</td>
        <td>${r.model ? `<code class="md-code">${escapeHtml(r.model)}</code>` : '—'}</td>
        <td>${r.effort ? `<span class="badge badge-planned">${escapeHtml(r.effort)}</span>` : '—'}</td>
        <td><span class="badge ${badgeCls}">${escapeHtml(r.sourceDetail)}</span></td>
      </tr>
    `
  }).join('')

  dom.contents.config.innerHTML = `
    ${errorBanner}
    <div class="selector-bar">
      <span class="evidence-summary">Default config file: <code class="md-code">${escapeHtml(cfg.modelsConfPath || '')}</code></span>
      <button type="button" class="toolbar-btn" data-open-models-editor="${escapeHtml(wt.id)}">
        <span>Edit in Models &amp; Roles</span>
      </button>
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
  if (state.activeSection !== 'worktrees') return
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

/* SECTION 2: Models & Roles Deep Settings Editor */
function getBaseFieldForScope(roleObj, scope) {
  const scoped = roleObj.scopes?.[scope]
  if (scoped && scoped.present && !scoped.error && scoped.agent && scoped.model && scoped.effort) {
    return {
      agent: scoped.agent,
      model: scoped.model,
      effort: scoped.effort,
      presentAtScope: true
    }
  }
  const precedence = ['worktree', 'local', 'global', 'models.conf']
  const inherited = precedence.slice(precedence.indexOf(scope) + 1)
    .map(key => roleObj.scopes?.[key]).find(value => value?.present)
  const base = scoped?.present ? scoped : inherited
  return {
    agent: base?.agent || 'codex',
    model: base?.model ?? '',
    effort: base?.effort || 'medium',
    presentAtScope: Boolean(scoped?.present)
  }
}

function isRoleDraftModified(roleObj, scope, draft) {
  if (!draft) return false
  const base = getBaseFieldForScope(roleObj, scope)
  return draft.agent !== base.agent || draft.model !== base.model || draft.effort !== base.effort
}

function scopeStatusNote(roleObj, scope, hasDraft) {
  if (hasDraft) return { text: 'Draft change', isDraft: true }
  const envScoped = roleObj.scopes?.env
  if (envScoped?.present) return { text: 'Env takes precedence', isDraft: false }

  if (scope === 'models.conf') {
    if (roleObj.source && roleObj.source.startsWith('git:')) {
      return { text: 'Git override active', isDraft: false }
    }
    return { text: roleObj.role === 'lead' ? 'Policy protected' : 'Default active', isDraft: false }
  }

  const order = ['worktree', 'local', 'global']
  const scopeIdx = order.indexOf(scope)
  for (let i = 0; i < scopeIdx; i++) {
    if (roleObj.scopes?.[order[i]]?.present) {
      return { text: 'Higher scope wins', isDraft: false }
    }
  }

  if (roleObj.scopes?.[scope]?.present) {
    return { text: 'Set in this scope', isDraft: false }
  }
  return { text: 'Inherited', isDraft: false }
}

function renderModelsScopeBar() {
  const { scope, targetWorktreeId, configData } = state.modelsEditor
  const locked = state.modelsEditor.busy || state.modelsEditor.loading
  dom.mobileScope.value = scope
  dom.mobileScope.disabled = locked
  dom.modelsWtSelect.disabled = locked
  for (const btn of dom.scopeButtons) {
    btn.disabled = locked
    const isActive = btn.dataset.configScope === scope
    btn.classList.toggle('is-active', isActive)
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false')
  }

  dom.modelsWtPickerWrap.hidden = scope !== 'worktree'
  dom.modelsWtSelect.innerHTML = state.worktrees
    .map(wt => {
      const suffix = wt.isMain ? ' (Main)' : ''
      const sel = wt.id === targetWorktreeId ? ' selected' : ''
      return `<option value="${escapeHtml(wt.id)}"${sel}>${escapeHtml(wt.name + suffix)}</option>`
    })
    .join('')

  const targetWt = state.worktrees.find(w => w.id === targetWorktreeId) || state.worktrees[0] || null
  if (scope === 'worktree') {
    dom.scopeTargetPath.textContent = targetWt
      ? `${repoDestination()} · ${targetWt.name} · ${targetWt.path}`
      : 'Select an available worktree'
    dom.scopeDescription.textContent = 'Writes apply only to the selected worktree via git config --worktree.'
  } else if (scope === 'local') {
    dom.scopeTargetPath.textContent = repoDestination()
    dom.scopeDescription.textContent = 'Writes apply to this repository and all its worktrees via git config --local.'
  } else if (scope === 'global') {
    dom.scopeTargetPath.textContent = `Machine · ${configData?.machineConfigPath || 'Git settings'}`
    dom.scopeDescription.textContent = 'Shared across all repositories on this machine.'
  } else {
    dom.scopeTargetPath.textContent = configData?.modelsConfPath || 'models.conf'
    dom.scopeDescription.textContent = 'Shared fallback defaults for all repositories.'
  }
  const shared = scope === 'global' || scope === 'models.conf'
  dom.modelsSaveTarget.textContent = (shared ? 'Shared · ' : '') + dom.scopeTargetPath.textContent
}

function pendingRoleUpdates() {
  const { scope, configData, drafts } = state.modelsEditor
  const roles = configData?.roles || []
  return roles.flatMap(role => {
    const draft = drafts.get(role.role)
    return isRoleDraftModified(role, scope, draft) ? [{ ...draft, role: role.role }] : []
  })
}

function unavailableSharedDrafts() {
  const { scope, configData, drafts } = state.modelsEditor
  if (scope !== 'models.conf') return []
  const currentRoles = new Set(configData?.roles.map(role => role.role))
  return [...drafts].filter(([role]) => !currentRoles.has(role))
}

function confirmDiscardUnavailableDrafts() {
  return unavailableSharedDrafts().length === 0 ||
    window.confirm('Discard unsaved drafts for unavailable roles?')
}

function renderModelsPreviewAndControls() {
  const { scope, configData, drafts, busy, saved } = state.modelsEditor
  const roles = configData?.roles || []
  const pendingUpdates = pendingRoleUpdates()
  const unavailable = unavailableSharedDrafts()
  dom.modelsUnavailableDrafts.hidden = unavailable.length === 0
  dom.modelsUnavailableDrafts.textContent = ''
  if (unavailable.length) {
    const summary = document.createElement('p')
    summary.textContent = configData
      ? 'These roles are missing from the current models.conf. Their drafts are kept. Refresh when the roles are available, or use Reset to discard.'
      : 'Role settings are unavailable. These drafts are kept until settings load or you use Reset.'
    const list = document.createElement('ul')
    for (const [role, draft] of unavailable) {
      const item = document.createElement('li')
      item.textContent = `${roleName(role)} · ${draft.agent} / ${draft.model} / ${draft.effort}`
      list.append(item)
    }
    dom.modelsUnavailableDrafts.append(summary, list)
  }

  dom.leadPolicyBanner.hidden = scope !== 'models.conf'
  document.getElementById('preview-heading').textContent = saved ? 'Changes saved' : 'Review change'

  if (pendingUpdates.length === 0) {
    dom.previewStatusBadge.className = unavailable.length ? 'badge status-badge badge-warn' :
      saved ? 'badge status-badge badge-success' : 'badge badge-neutral'
    dom.previewStatusBadge.textContent = unavailable.length ? `${unavailable.length} unavailable` :
      saved ? 'Applied' : 'No pending changes'
    dom.modelsPreviewCode.textContent = saved?.command ||
      (unavailable.length ? 'No drafts can be saved in this scope.' : 'No unsaved changes in this scope.')
    dom.modelsDiff.hidden = !saved
    if (saved) dom.modelsDiff.innerHTML = saved.diff
    dom.modelsDiscardBtn.textContent = saved && !drafts.size ? 'Back to settings' : 'Reset'
    dom.modelsDiscardBtn.disabled = busy || (!saved && !drafts.size)
    dom.modelsSaveBtn.hidden = Boolean(saved)
    dom.modelsSaveBtn.disabled = true
    return
  }

  dom.modelsSaveBtn.hidden = false
  dom.modelsDiscardBtn.textContent = 'Reset'
  dom.previewStatusBadge.className = 'badge status-badge badge-warn'
  dom.previewStatusBadge.textContent = `${pendingUpdates.length} pending`
  dom.modelsDiff.hidden = false
  dom.modelsDiff.innerHTML = pendingUpdates.map(update => {
    const original = getBaseFieldForScope(roles.find(role => role.role === update.role), scope)
    return ['agent', 'model', 'effort'].filter(field => original[field] !== update[field]).map(field => `
      <div><strong>${escapeHtml(roleName(update.role))} ${field}</strong><br>
        <code>${escapeHtml(original[field] || '—')}</code> → <code>${escapeHtml(update[field] || '—')}</code>
      </div>`).join('')
  }).join('')

  const previewLines = []
  if (scope === 'models.conf') {
    for (const upd of pendingUpdates) {
      const upper = upd.role.toUpperCase()
      previewLines.push(`${upper}_AGENT=${upd.agent}`)
      previewLines.push(`${upper}_MODEL=${upd.model}`)
      previewLines.push(`${upper}_EFFORT=${upd.effort}`)
    }
  } else {
    if (scope === 'worktree' && !configData?.worktreeConfigEnabled) {
      previewLines.push('git config --local extensions.worktreeConfig true')
    }
    for (const upd of pendingUpdates) {
      previewLines.push(
        `git config --${scope} --replace-all \\\n  ass3m.${upd.role} \\\n  ${shellQuote(`${upd.agent}/${upd.model}/${upd.effort}`)}`
      )
    }
  }

  dom.modelsPreviewCode.textContent = previewLines.join('\n')
  dom.modelsDiscardBtn.disabled = busy
  dom.modelsSaveBtn.disabled = busy || state.modelsEditor.loading || !state.repoReady
}

function renderModelsTable() {
  const { scope, configData, drafts, busy, loading } = state.modelsEditor
  const roles = configData?.roles || []
  renderModelsScopeBar()
  dom.mobileRole.replaceChildren()
  for (const role of roles) {
    dom.mobileRole.add(new Option(roleName(role.role), role.role, false, role.role === state.modelsEditor.mobileRole))
  }
  dom.mobileRole.disabled = loading || busy || roles.length === 0

  if (roles.length === 0) {
    dom.modelsTableContainer.innerHTML = '<div class="empty-card"><p>No configured roles found.</p></div>'
    renderModelsPreviewAndControls()
    return
  }

  const rowsHtml = roles.map(roleObj => {
    const base = getBaseFieldForScope(roleObj, scope)
    const draft = drafts.get(roleObj.role) || base
    const modified = isRoleDraftModified(roleObj, scope, drafts.get(roleObj.role))
    const statusInfo = scopeStatusNote(roleObj, scope, modified)
    const displayName = escapeHtml(roleName(roleObj.role))

    const agentOpts = AGENT_OPTIONS.map(a => {
      const sel = draft.agent === a ? ' selected' : ''
      return `<option value="${escapeHtml(a)}"${sel}>${escapeHtml(a)}</option>`
    }).join('')

    const effortSet = [...EFFORT_OPTIONS]
    if (draft.effort && !effortSet.includes(draft.effort)) {
      effortSet.unshift(draft.effort)
    }
    const effortOpts = effortSet.map(e => {
      const sel = draft.effort === e ? ' selected' : ''
      return `<option value="${escapeHtml(e)}"${sel}>${escapeHtml(e)}</option>`
    }).join('')

    const locked = busy || loading || (scope === 'models.conf' && roleObj.role === 'lead')
    const canClearOverride = scope !== 'models.conf' && Boolean(roleObj.scopes?.[scope]?.present)
    const editClass = modified ? ' is-edited' : ''

    let actionBtns = ''
    if (modified) {
      actionBtns += `<button type="button" class="mini-btn" data-revert-role="${escapeHtml(roleObj.role)}"${locked ? ' disabled' : ''}>Revert</button>`
    }
    if (canClearOverride) {
      actionBtns += `<button type="button" class="mini-btn" data-clear-role="${escapeHtml(roleObj.role)}"${locked || !state.repoReady ? ' disabled' : ''}>Clear override</button>
        <span class="write-destination">${escapeHtml(dom.modelsSaveTarget.textContent)}</span>`
    }

    return `
      <tr data-role-row="${escapeHtml(roleObj.role)}" class="${roleObj.role === dom.mobileRole.value ? 'is-mobile-role' : ''}">
        <td>
          <span class="role-name">${displayName}</span>
          <span class="role-status-note${statusInfo.isDraft ? ' is-draft' : ''}" data-role-note="${escapeHtml(roleObj.role)}">${escapeHtml(statusInfo.text)}</span>
        </td>
        <td>
          <span class="mobile-only field-label">Agent</span>
          <select class="form-select${editClass}" autocomplete="off" data-role-field="agent" data-role="${escapeHtml(roleObj.role)}" aria-label="Agent for ${displayName}"${locked ? ' disabled' : ''}>
            ${agentOpts}
          </select>
        </td>
        <td>
          <span class="mobile-only field-label">Model</span>
          <input
            type="text"
            class="form-input form-mono${editClass}"
            autocomplete="off"
            data-role-field="model"
            data-role="${escapeHtml(roleObj.role)}"
            value="${escapeHtml(draft.model)}"
            placeholder="model-id"
            spellcheck="false"
            aria-label="Model for ${displayName}"
            ${locked ? 'disabled' : ''}
          >
        </td>
        <td>
          <span class="mobile-only field-label">Effort</span>
          <select class="form-select${editClass}" autocomplete="off" data-role-field="effort" data-role="${escapeHtml(roleObj.role)}" aria-label="Effort for ${displayName}"${locked ? ' disabled' : ''}>
            ${effortOpts}
          </select>
        </td>
        <td>
          <span class="badge ${sourceBadgeClass(roleObj.source, Boolean(roleObj.error))}">${escapeHtml(({env: 'Environment', 'git:worktree': 'Worktree', 'git:local': 'Repo', 'git:global': 'Machine'})[roleObj.source] || roleObj.sourceDetail)}</span>
          <span class="role-status-note" title="Effective agent, model and effort">${escapeHtml([roleObj.agent, roleObj.model, roleObj.effort].filter(Boolean).join(' / '))}</span>
          ${roleObj.error ? `<span class="role-status-note">${escapeHtml(roleObj.error)}</span>` : ''}
        </td>
        <td>
          <div class="row-actions">${actionBtns}</div>
        </td>
      </tr>
    `
  }).join('')

  dom.modelsTableContainer.innerHTML = `
    <div class="config-table-wrap">
      <table class="config-table">
        <thead>
          <tr>
            <th>Role</th>
            <th>Agent</th>
            <th>Model</th>
            <th>Effort</th>
            <th>Effective Source</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>
  `

  renderModelsPreviewAndControls()
}

async function loadModelsSection() {
  if (state.activeSection !== 'models' || state.modelsEditor.busy) return
  if (!state.modelsEditor.targetWorktreeId && state.worktrees.length > 0) {
    state.modelsEditor.targetWorktreeId = state.selectedWorktreeId || state.worktrees[0].id
  }

  state.modelsEditor.loading = true
  renderModelsTable()
  const seq = ++state.modelsSeq
  const wtQuery = state.modelsEditor.targetWorktreeId
    ? `?worktreeId=${encodeURIComponent(state.modelsEditor.targetWorktreeId)}`
    : ''

  try {
    const cfg = await fetchRepoJson(`/config${wtQuery}`)
    if (seq !== state.modelsSeq) return
    state.modelsEditor.configData = cfg
  } catch (err) {
    if (seq !== state.modelsSeq) return
    state.modelsEditor.configData = null
    setFeedbackBanner(dom.modelsFeedback, 'danger', `Failed to load role settings: ${err.message}`)
  } finally {
    if (seq === state.modelsSeq) {
      state.modelsEditor.loading = false
      renderModelsTable()
    }
  }
}

async function saveModelsDraft() {
  if (!state.repoReady || state.leaving || state.modelsEditor.busy || state.modelsEditor.loading) return
  const { scope, targetWorktreeId, configData, drafts } = state.modelsEditor
  const updates = pendingRoleUpdates()
  const invalid = updates.find(update => !update.model || /\s/.test(update.model))
  if (invalid) {
    setFeedbackBanner(dom.modelsFeedback, 'danger',
      `Model for role '${invalid.role}' must be non-empty and contain no whitespace.`)
    return
  }

  if (updates.length === 0) return
  const saved = { diff: dom.modelsDiff.innerHTML, command: dom.modelsPreviewCode.textContent }
  let reloadSettings = false

  state.modelsEditor.busy = true
  updatePickerState()
  renderModelsTable()
  try {
    const res = await mutateJson('/config', 'PUT', {
      scope,
      worktreeId: targetWorktreeId || undefined,
      expectedModelsConfPath: scope === 'models.conf' ? configData.modelsConfPath : undefined,
      updates
    })
    for (const { role } of updates) drafts.delete(role)
    state.modelsEditor.configData = res.config
    state.modelsEditor.saved = saved
    setFeedbackBanner(
      dom.modelsFeedback,
      'success',
      `Saved ${updates.length} role update${updates.length > 1 ? 's' : ''} to ${scope}.`
    )
  } catch (err) {
    reloadSettings = scope === 'models.conf' && err.status === 409
    if (reloadSettings) state.modelsEditor.configData = null
    setFeedbackBanner(dom.modelsFeedback, 'danger', err.message)
  } finally {
    state.modelsEditor.busy = false
    updatePickerState()
    renderModelsTable()
    if (reloadSettings) await loadModelsSection()
  }
}

async function clearScopedRoleOverride(role) {
  const { scope, targetWorktreeId } = state.modelsEditor
  if (!state.repoReady || state.leaving || scope === 'models.conf' || state.modelsEditor.busy || state.modelsEditor.loading) return

  state.modelsEditor.busy = true
  updatePickerState()
  renderModelsTable()
  try {
    const res = await mutateJson('/config', 'DELETE', {
      scope,
      worktreeId: targetWorktreeId || undefined,
      role
    })
    state.modelsEditor.drafts.delete(role)
    state.modelsEditor.configData = res.config
    setFeedbackBanner(dom.modelsFeedback, 'success', `Cleared ${scope} override for '${role}'.`)
  } catch (err) {
    setFeedbackBanner(dom.modelsFeedback, 'danger', err.message)
  } finally {
    state.modelsEditor.busy = false
    updatePickerState()
    renderModelsTable()
  }
}

/* SECTION 3: Guides & Rules Inspector */
function renderGuidesNav() {
  const query = dom.guideSearch.value.trim().toLowerCase()
  const guides = state.guides.list.filter(guide => `${guide.name} ${guide.title}`.toLowerCase().includes(query))
  dom.guideSelect.replaceChildren()
  for (const guide of guides) {
    dom.guideSelect.add(new Option(guide.name, guide.name, false, guide.name === state.guides.selectedName))
  }
  dom.guideSelect.disabled = guides.length === 0

  if (guides.length === 0) {
    dom.guidesNav.innerHTML = '<div class="sidebar-empty">No guide files found.</div>'
    return
  }

  const coreGuides = guides.filter(g => g.kind === 'guide')
  const templates = guides.filter(g => g.kind === 'template')

  const renderGroup = (label, items) => {
    if (items.length === 0) return ''
    const buttons = items.map(g => {
      const active = g.name === state.guides.selectedName ? ' is-active' : ''
      return `
        <button type="button" class="guide-nav-item${active}" ${active ? 'aria-current="true"' : ''} data-guide-name="${escapeHtml(g.name)}">
          <code class="guide-nav-name">${escapeHtml(g.name)}</code>
        </button>
      `
    }).join('')
    return (label ? `<div class="guides-group-label">${escapeHtml(label)}</div>` : '') + buttons
  }

  dom.guidesNav.innerHTML =
    renderGroup('', coreGuides) +
    renderGroup('Templates', templates)
}

async function loadSelectedGuideBody(seq) {
  const chosen = state.guides.selectedName
  if (!chosen) {
    dom.guidesReader.innerHTML = '<div class="empty-card"><p>Select a guide to inspect.</p></div>'
    return
  }

  try {
    const doc = await fetchJson(`/api/guides/${encodeURIComponent(chosen)}`)
    if (seq !== state.guidesSeq) return
    state.guides.loadedName = chosen
    dom.guidesReader.innerHTML = `
      <article class="doc-card">
        <div class="guide-reader-header">
          <code class="wt-path">${escapeHtml(doc.relPath)}</code>
          <span class="badge badge-neutral">Read-only</span>
        </div>
        <div class="markdown-body">${renderMarkdown(doc.markdown)}</div>
      </article>
    `
  } catch (err) {
    if (seq !== state.guidesSeq) return
    dom.guidesReader.innerHTML = `<div class="alert-banner alert-danger" role="alert">${escapeHtml(err.message)}</div>`
  }
}

async function loadGuidesSection() {
  if (state.activeSection !== 'guides') return
  const seq = ++state.guidesSeq
  try {
    const listing = await fetchJson('/api/guides')
    if (seq !== state.guidesSeq) return
    state.guides.list = listing.guides || []
    if (
      !state.guides.selectedName ||
      !state.guides.list.some(g => g.name === state.guides.selectedName)
    ) {
      state.guides.selectedName = state.guides.list[0]?.name || null
    }
    renderGuidesNav()
    await loadSelectedGuideBody(seq)
  } catch (err) {
    if (seq !== state.guidesSeq) return
    dom.guidesReader.innerHTML = `<div class="alert-banner alert-danger" role="alert">Failed to load guides: ${escapeHtml(err.message)}</div>`
  }
}

/* SECTION 4: Doctor & Hygiene */
function renderDoctorView(data) {
  const missing = data.clis.filter(cli => cli.kind === 'agent' && !cli.found)
  const broken = data.installLinks.filter(link => !link.healthy)
  document.getElementById('doctor-summary').innerHTML = missing.length || broken.length
    ? `<strong>⚠ &nbsp;${missing.length ? `${missing.length} adapter${missing.length === 1 ? '' : 's'} unavailable` : 'Installation paths need attention'}</strong>
       <span>${missing.length ? `${missing.map(cli => escapeHtml(cli.name)).join(', ')} missing on PATH.` : ''} ${broken.length ? `${broken.length} installation path${broken.length === 1 ? '' : 's'} unavailable.` : ''}</span>`
    : '<strong>✓ &nbsp; Installation checks passed</strong>'
  const linksHtml = (data.installLinks || []).map(item => {
    const badgeCls = item.healthy ? 'badge-success' : 'badge-warn'
    return `
      <div class="diag-row">
        <div class="diag-row-main">
          <code class="diag-key" title="${escapeHtml(item.target || item.path)}">${escapeHtml(item.label)}</code>
        </div>
        <span class="badge ${badgeCls}">${escapeHtml(item.statusLabel)}</span>
      </div>
    `
  }).join('')

  const renderCli = cli => {
    const badgeCls = cli.found ? 'badge-success' : 'badge-warn'
    const label = cli.found ? 'Found' : 'Missing'
    const title = cli.version ? `${cli.path} (${cli.version})` : (cli.path || 'Not found on PATH')
    return `
      <div class="cli-tile" data-kind="${cli.kind}" title="${escapeHtml(title)}">
        <code class="cli-name">${escapeHtml(cli.name)}</code>
        <span class="badge ${badgeCls}">${label}</span>
      </div>
    `
  }

  const adapters = data.clis.filter(cli => cli.kind === 'agent').map(renderCli).join('')
  const runtimeTools = data.clis.filter(cli => cli.kind === 'runtime').map(renderCli).join('')
  const plug = data.plugin
  const pluginRunning = ['running', 'idle'].includes(plug.hostStatus)
  const plugStatus = pluginRunning ? 'Loaded' : plug.hostStatus || (plug.valid ? 'Valid manifest' : 'Unavailable')
  const orcaVersion = data.clis.find(cli => cli.name === 'orca')?.version
  const pluginBodyHtml = `
    <div class="diag-list">
      <div class="diag-row">
        <code>${escapeHtml(plug.id || 'ass3m')}</code>
        <span class="badge status-badge ${pluginRunning || plug.valid ? 'badge-success' : 'badge-warn'}">${escapeHtml(plugStatus)}</span>
      </div>
      <div class="diag-row">
        <span class="diag-key">Host version</span>
        <span class="badge badge-neutral">${escapeHtml(orcaVersion || 'Unavailable')}</span>
      </div>
      <div class="diag-row">
        <span class="diag-key">Tracker</span>
        <span class="badge status-badge ${pluginRunning || plug.valid ? 'badge-success' : 'badge-neutral'}">${pluginRunning || plug.valid ? 'Available' : 'Unavailable'}</span>
      </div>
    </div>
  `

  dom.doctorCards.innerHTML = `
    <section class="diag-card">
      <div class="diag-header">
        <h2 class="diag-title">Live links</h2>
        <p class="diag-subtitle">Installed entry points</p>
      </div>
      <div class="diag-list">${linksHtml}</div>
    </section>

    <section class="diag-card cli-card">
      <div class="diag-header">
        <h2 class="diag-title">CLI adapters</h2>
        <p class="diag-subtitle">Resolved from PATH</p>
      </div>
      <div class="cli-grid">${adapters}</div>
      <details class="runtime-tools"><summary>Runtime tools</summary><div class="cli-grid">${runtimeTools}</div></details>
    </section>

    <section class="diag-card">
      <div class="diag-header">
        <h2 class="diag-title">Orca Tracker</h2>
        <p class="diag-subtitle">Plugin status</p>
      </div>
      ${pluginBodyHtml}
    </section>
  `

  const mergedInfo = data.mergedBranches || { baseExists: false, branches: [] }
  const branches = mergedInfo.branches || []
  dom.mergedBranchesCount.textContent = String(branches.filter(branch => !branch.checkedOut).length)

  if (!mergedInfo.baseExists) {
    dom.mergedBranchesContainer.innerHTML =
      '<div class="empty-card"><p>No local <code>main</code> branch exists in this repository yet.</p></div>'
    return
  }

  if (branches.length === 0) {
    dom.mergedBranchesContainer.innerHTML =
      '<div class="empty-card"><h3>All clean</h3><p>No merged local branches are waiting for cleanup.</p></div>'
    return
  }

  const branchRows = branches.map(br => `
    <tr>
      <td><code class="md-code">${escapeHtml(br.name)}</code></td>
      <td><code>${escapeHtml(br.mergedInto)}</code></td>
      <td><span class="mono-pill" title="${escapeHtml(br.headSha)}">${escapeHtml(br.headShort)}</span></td>
      <td><span class="badge ${br.checkedOut ? 'badge-warn' : 'badge-neutral'}">${br.checkedOut ? 'Checked out' : 'No checkout'}</span></td>
      <td>
        ${br.checkedOut ? '<span class="wt-path">Unavailable</span>' : `<button
          type="button"
          class="mini-btn"
          data-delete-branch="${escapeHtml(br.name)}"
          ${state.doctor.busy ? 'disabled' : ''}
        >
          Delete branch
        </button>`}
      </td>
    </tr>
  `).join('')

  dom.mergedBranchesContainer.innerHTML = `
    <div class="config-table-wrap">
      <table class="config-table">
        <thead>
          <tr>
            <th>Local branch</th>
            <th>Merged into</th>
            <th>Tip SHA</th>
            <th>Worktree</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${branchRows}
        </tbody>
      </table>
    </div>
  `
}

async function loadDoctorSection() {
  if (state.activeSection !== 'doctor') return
  const seq = ++state.doctorSeq
  dom.doctorRunBtn.classList.add('is-busy')
  try {
    const data = await fetchRepoJson('/doctor')
    if (seq !== state.doctorSeq) return
    state.doctor.data = data
    renderDoctorView(data)
  } catch (err) {
    if (seq !== state.doctorSeq) return
    setFeedbackBanner(dom.hygieneFeedback, 'danger', `Doctor check failed: ${err.message}`)
  } finally {
    dom.doctorRunBtn.classList.remove('is-busy')
  }
}

/* Safe Branch Deletion Modal */
function openBranchDeleteModal(branchName, opener) {
  if (!state.repoReady || state.leaving || state.doctor.busy) return
  const branch = state.doctor.data?.mergedBranches.branches.find(item => item.name === branchName && !item.checkedOut)
  if (!branch) return
  state.doctor.pendingDeleteBranch = branch
  document.getElementById('branch-modal-name').textContent = branch.name
  document.getElementById('branch-modal-repo').textContent = repoDestination()
  state.doctor.modalOpener = opener || null
  dom.branchModalCmd.textContent = `git branch -d -- ${shellQuote(branch.name)}`
  dom.branchModal.hidden = false
  dom.branchModalCancel.focus()
}

function closeBranchDeleteModal() {
  if (dom.branchModal.hidden) return
  dom.branchModal.hidden = true
  state.doctor.pendingDeleteBranch = null
  const opener = state.doctor.modalOpener
  state.doctor.modalOpener = null
  if (opener && document.contains(opener)) {
    opener.focus()
  }
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

async function confirmBranchDelete() {
  const branch = state.doctor.pendingDeleteBranch
  if (!state.repoReady || state.leaving || !branch || state.doctor.busy) return
  state.doctor.busy = true
  updatePickerState()
  dom.branchModalConfirm.disabled = true
  dom.branchModalCancel.disabled = true
  try {
    await mutateJson('/hygiene/delete-branch', 'POST', { branch: branch.name, headSha: branch.headSha, confirmed: true })
    closeBranchDeleteModal()
    setFeedbackBanner(dom.hygieneFeedback, 'success', `Deleted merged local branch '${branch.name}'.`)
    await loadDoctorSection()
    dom.doctorRunBtn.focus()
  } catch (err) {
    closeBranchDeleteModal()
    setFeedbackBanner(dom.hygieneFeedback, 'danger', err.message)
  } finally {
    state.doctor.busy = false
    updatePickerState()
    dom.branchModalConfirm.disabled = false
    dom.branchModalCancel.disabled = false
  }
}

/* Dashboard Refresh */
async function refreshDashboard() {
  if (state.leaving || !state.repo) return
  if (state.refreshPromise) return state.refreshPromise
  dom.refreshBtn.classList.add('is-busy')
  state.refreshPromise = (async () => {
    try {
      const payload = await fetchRepoJson('/worktrees')
      dom.globalError.hidden = true
      if (state.leaving) return
      state.repoReady = true
      state.worktrees = payload.worktrees || []

      const stillExists = state.worktrees.some(wt => wt.id === state.selectedWorktreeId)
      if (!stillExists) {
        const preferred =
          state.worktrees.find(wt => !wt.isMain && wt.hasFlow) ||
          state.worktrees.find(wt => wt.hasFlow) ||
          state.worktrees[0] ||
          null
        state.selectedWorktreeId = preferred ? preferred.id : null
        setMobileDetail(false)
      }

      if (!state.modelsEditor.busy && !state.worktrees.some(wt => wt.id === state.modelsEditor.targetWorktreeId)) {
        if (state.modelsEditor.targetWorktreeId) {
          if (state.modelsEditor.scope !== 'models.conf') state.modelsEditor.drafts.clear()
          state.modelsEditor.saved = null
          state.modelsEditor.configData = null
          state.modelsSeq++
        }
        state.modelsEditor.targetWorktreeId = state.selectedWorktreeId || state.worktrees[0]?.id || null
      }

      renderSidebar()
      renderWorktreeStatus()

      if (state.activeSection === 'worktrees') {
        await loadActiveTabDetail()
      } else if (state.activeSection === 'models') {
        if ((!state.modelsEditor.configData || state.modelsEditor.drafts.size === 0) && !state.modelsEditor.busy) {
          await loadModelsSection()
        }
      } else if (state.activeSection === 'guides') {
        if (!state.guides.loadedName) await loadGuidesSection()
      } else if (state.activeSection === 'doctor') {
        if (!state.doctor.busy && dom.branchModal.hidden) {
          await loadDoctorSection()
        }
      }
    } catch (err) {
      if (state.leaving) return
      if ([404, 409].includes(err.status)) {
        showUnavailable('This repository is no longer available.')
        return
      }
      dom.globalError.textContent = `Could not refresh worktrees: ${err.message}`
      dom.globalError.hidden = false
    } finally {
      dom.refreshBtn.classList.remove('is-busy')
      state.refreshPromise = null
      if (state.refreshQueued && !state.leaving) {
        state.refreshQueued = false
        refreshDashboard()
      }
    }
  })()
  return state.refreshPromise
}

/* Lightbox Modal */
function openLightbox(images, index, opener) {
  if (state.leaving) return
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

function trapFocusInList(event, elements) {
  if (event.key !== 'Tab') return
  const focusables = elements.filter(el => el && !el.disabled && !el.hidden)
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
    es = new EventSource(scopedApi('/events'))
  } catch {
    setSseStatus('offline', 'Offline')
    return
  }

  let sseDebounce
  state.disconnectStream = () => {
    clearTimeout(sseDebounce)
    es.close()
  }

  const scheduleRefresh = () => {
    if (state.leaving || !dom.unavailable.hidden) return
    setSseStatus('live', 'Live')
    clearTimeout(sseDebounce)
    sseDebounce = setTimeout(() => {
      if (state.leaving) return
      if (state.refreshPromise) state.refreshQueued = true
      else refreshDashboard()
    }, 80)
  }

  es.addEventListener('ready', scheduleRefresh)
  es.addEventListener('change', scheduleRefresh)
  es.addEventListener('error', () => {
    if (state.leaving) return
    if (es.readyState === EventSource.CLOSED) setSseStatus('offline', 'Offline')
    else setSseStatus('reconnecting', 'Reconnecting')
  })
}

/* Event Listeners */
dom.themeToggle.addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
  applyTheme(current === 'dark' ? 'light' : 'dark', true)
})

dom.refreshBtn.addEventListener('click', () => {
  if (state.activeSection === 'guides') {
    loadGuidesSection()
  } else if (state.activeSection === 'doctor') {
    loadDoctorSection()
  } else if (state.activeSection === 'models') {
    loadModelsSection()
  } else {
    refreshDashboard()
  }
})

const mobileViewport = matchMedia('(max-width: 820px)')
dom.worktreeBack.addEventListener('click', () => {
  setMobileDetail(false)
  dom.worktreeList.querySelector('[aria-pressed="true"]')?.focus()
})

for (const btn of dom.navButtons) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.navSection
    if (target) switchSection(target)
  })
}

for (const btn of dom.filterButtons) {
  btn.addEventListener('click', () => {
    state.activeFilter = btn.dataset.filter || 'all'
    renderSidebar()
  })
}

dom.searchInput.addEventListener('input', () => {
  state.searchQuery = dom.searchInput.value.trim()
  dom.searchClear.hidden = dom.searchInput.value.length === 0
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
  if (state.selectedWorktreeId !== nextId) {
    const worktree = state.worktrees.find(wt => wt.id === nextId)
    state.activeTab = /^(?:FAIL|BLOCKED)/.test(worktree?.testerResult || '') ? 'tests' : 'plan'
  }
  state.selectedWorktreeId = nextId
  if (mobileViewport.matches) {
    setMobileDetail(true)
    document.getElementById('main-stage').scrollTop = 0
  }
  renderSidebar()
  loadActiveTabDetail()
  if (mobileViewport.matches) dom.worktreeBack.focus()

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

dom.contents.config.addEventListener('click', event => {
  const jumpBtn = event.target.closest('[data-open-models-editor]')
  if (!jumpBtn) return
  const wtId = jumpBtn.getAttribute('data-open-models-editor')
  if (wtId && !state.modelsEditor.busy && !state.modelsEditor.loading) {
    if (!confirmDiscardUnavailableDrafts()) return
    state.modelsEditor.drafts.clear()
    state.modelsEditor.saved = null
    state.modelsEditor.targetWorktreeId = wtId
    state.modelsEditor.scope = 'worktree'
  }
  switchSection('models')
})

/* Models & Roles Editor Listeners */
function changeScope(scope) {
  if (scope === state.modelsEditor.scope || state.modelsEditor.busy || state.modelsEditor.loading) return
  if (!confirmDiscardUnavailableDrafts()) {
    dom.mobileScope.value = state.modelsEditor.scope
    return
  }
  state.modelsEditor.scope = scope
  state.modelsEditor.drafts.clear()
  state.modelsEditor.saved = null
  setFeedbackBanner(dom.modelsFeedback, 'success', '')
  renderModelsTable()
}

for (const btn of dom.scopeButtons) {
  btn.addEventListener('click', () => changeScope(btn.dataset.configScope))
}
dom.mobileScope.addEventListener('change', () => changeScope(dom.mobileScope.value))
dom.mobileRole.addEventListener('change', () => {
  state.modelsEditor.mobileRole = dom.mobileRole.value
  renderModelsTable()
  dom.mobileRole.focus()
})

dom.modelsWtSelect.addEventListener('change', () => {
  state.modelsEditor.saved = null
  state.modelsEditor.targetWorktreeId = dom.modelsWtSelect.value
  state.modelsEditor.drafts.clear()
  setFeedbackBanner(dom.modelsFeedback, 'success', '')
  loadModelsSection()
})

function updateRoleDraftFromInput(target) {
  state.modelsEditor.saved = null
  const role = target.getAttribute('data-role')
  const field = target.getAttribute('data-role-field')
  if (!role || !field || !state.modelsEditor.configData) return
  const roleObj = state.modelsEditor.configData.roles.find(r => r.role === role)
  if (!roleObj) return

  const base = getBaseFieldForScope(roleObj, state.modelsEditor.scope)
  const current = state.modelsEditor.drafts.get(role) || {
    agent: base.agent,
    model: base.model,
    effort: base.effort
  }
  const next = { ...current, [field]: target.value.trim() }

  if (!isRoleDraftModified(roleObj, state.modelsEditor.scope, next)) {
    state.modelsEditor.drafts.delete(role)
  } else {
    state.modelsEditor.drafts.set(role, next)
  }

  // Update visual styling without replacing active text input focus
  if (target.tagName === 'INPUT') {
    const modified = state.modelsEditor.drafts.has(role)
    const row = target.closest('[data-role-row]')
    if (row) {
      for (const ctrl of row.querySelectorAll('[data-role-field]')) {
        ctrl.classList.toggle('is-edited', modified)
      }
      const noteEl = row.querySelector('[data-role-note]')
      if (noteEl) {
        const statusInfo = scopeStatusNote(roleObj, state.modelsEditor.scope, modified)
        noteEl.textContent = statusInfo.text
        noteEl.classList.toggle('is-draft', statusInfo.isDraft)
      }
    }
    renderModelsPreviewAndControls()
  } else {
    renderModelsTable()
  }
}

dom.modelsTableContainer.addEventListener('input', event => {
  if (event.target.matches('input[data-role-field]')) {
    updateRoleDraftFromInput(event.target)
  }
})

dom.modelsTableContainer.addEventListener('change', event => {
  if (event.target.matches('select[data-role-field]')) {
    const role = event.target.dataset.role
    const field = event.target.dataset.roleField
    updateRoleDraftFromInput(event.target)
    dom.modelsTableContainer.querySelector(`[data-role="${role}"][data-role-field="${field}"]`)?.focus()
  }
})

dom.modelsTableContainer.addEventListener('click', event => {
  const revertBtn = event.target.closest('[data-revert-role]')
  if (revertBtn) {
    const role = revertBtn.getAttribute('data-revert-role')
    state.modelsEditor.drafts.delete(role)
    renderModelsTable()
    return
  }

  const clearBtn = event.target.closest('[data-clear-role]')
  if (clearBtn) {
    const role = clearBtn.getAttribute('data-clear-role')
    if (role) clearScopedRoleOverride(role)
  }
})

dom.modelsDiscardBtn.addEventListener('click', () => {
  state.modelsEditor.saved = null
  state.modelsEditor.drafts.clear()
  setFeedbackBanner(dom.modelsFeedback, 'success', '')
  renderModelsTable()
})

dom.modelsSaveBtn.addEventListener('click', () => {
  saveModelsDraft()
})

/* Guides & Doctor Listeners */
dom.guidesNav.addEventListener('click', event => {
  const btn = event.target.closest('[data-guide-name]')
  if (!btn) return
  selectGuide(btn.dataset.guideName)
  dom.guidesNav.querySelector('[aria-current]')?.focus()
})

function selectGuide(name) {
  if (!name) return
  state.guides.selectedName = name
  renderGuidesNav()
  loadSelectedGuideBody(++state.guidesSeq)
}

dom.guideSearch.addEventListener('input', () => {
  const previous = state.guides.selectedName
  renderGuidesNav()
  if (!dom.guideSelect.value) return
  if (![...dom.guideSelect.options].some(option => option.value === previous)) selectGuide(dom.guideSelect.value)
})
dom.guideSelect.addEventListener('change', () => {
  selectGuide(dom.guideSelect.value)
})

dom.doctorRunBtn.addEventListener('click', () => {
  setFeedbackBanner(dom.hygieneFeedback, 'success', '')
  loadDoctorSection()
})

dom.mergedBranchesContainer.addEventListener('click', event => {
  const delBtn = event.target.closest('[data-delete-branch]')
  if (!delBtn) return
  const branch = delBtn.getAttribute('data-delete-branch')
  if (branch) openBranchDeleteModal(branch, delBtn)
})

dom.branchModalCancel.addEventListener('click', closeBranchDeleteModal)
dom.branchModalBackdrop.addEventListener('click', () => {
  if (!state.doctor.busy) closeBranchDeleteModal()
})
dom.branchModalConfirm.addEventListener('click', confirmBranchDelete)

/* Lightbox Listeners */
dom.lightboxClose.addEventListener('click', closeLightbox)
dom.lightboxBackdrop.addEventListener('click', closeLightbox)
dom.lightboxPrev.addEventListener('click', () => stepLightbox(-1))
dom.lightboxNext.addEventListener('click', () => stepLightbox(1))

document.addEventListener('keydown', event => {
  if (!dom.branchModal.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!state.doctor.busy) closeBranchDeleteModal()
      return
    }
    trapFocusInList(event, [dom.branchModalCancel, dom.branchModalConfirm])
    return
  }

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
    trapFocusInList(event, [dom.lightboxPrev, dom.lightboxNext, dom.lightboxClose])
    return
  }

})

/* Repository selection */
function hideRepoContent() {
  dom.layout.hidden = true
  dom.layout.inert = true
  dom.branchModal.hidden = true
  dom.lightbox.hidden = true
  dom.lightboxImg.removeAttribute('src')
  state.doctor.pendingDeleteBranch = null
  state.doctor.modalOpener = null
  state.lightbox.open = false
  state.lightbox.opener = null
  state.detailSeq++
  state.modelsSeq++
  state.doctorSeq++
  state.guidesSeq++
  state.repoReady = false
  state.refreshQueued = false
  state.disconnectStream?.()
}

function showUnavailable(message) {
  hideRepoContent()
  pageReads.abort()
  dom.repoName.textContent = 'Repository unavailable'
  dom.repoName.removeAttribute('title')
  dom.unavailableMessage.textContent = message
  dom.unavailable.hidden = false
  setSseStatus('offline', 'Offline')
  updatePickerState()
}

dom.repoPicker.addEventListener('change', () => {
  const next = dom.repoPicker.value
  const previous = state.repo?.id || ''
  if (next === previous) return
  if (!state.repos.has(next) || dom.repoPicker.disabled ||
      (state.modelsEditor.drafts.size && !window.confirm('Discard unsaved role changes and switch repositories?'))) {
    dom.repoPicker.value = previous
    return
  }
  state.leaving = true
  hideRepoContent()
  pageReads.abort()
  updatePickerState()
  location.replace(`/?${new URLSearchParams({ repo: next, section: state.activeSection })}`)
})

window.addEventListener('pagehide', () => {
  state.leaving = true
  hideRepoContent()
  pageReads.abort()
})
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload()
  else if (state.repo) dom.repoPicker.value = state.repo.id
})

async function boot() {
  document.getElementById('local-endpoint').textContent = location.host
  initTheme()
  const query = new URLSearchParams(location.search)
  const repoParams = query.getAll('repo')
  const sectionParams = query.getAll('section')
  if (sectionParams.length === 1 && SECTION_NAMES.has(sectionParams[0])) switchSection(sectionParams[0], false)

  try {
    const catalog = await fetchJson('/api/repos')
    if (state.leaving) return
    state.repos = new Map(catalog.repos.map(repo => [repo.id, Object.freeze(repo)]))
    const selected = repoParams.length === 0 ? catalog.launchId : repoParams.length === 1 ? repoParams[0] : ''
    state.repo = state.repos.get(selected) || null
    if (!state.repo) dom.repoPicker.add(new Option('Select a repository', '', true, true))
    for (const repo of state.repos.values()) {
      dom.repoPicker.add(new Option(`${repo.label} · ${repo.root}`, repo.id))
    }
    updatePickerState()
    if (!state.repo) {
      showUnavailable('The requested repository is unavailable.')
      return
    }
    dom.repoPicker.value = state.repo.id
    dom.repoName.textContent = state.repo.label
    dom.repoName.title = state.repo.root
    dom.layout.hidden = false
    dom.layout.inert = false
    refreshDashboard()
    connectSse()
  } catch (err) {
    if (!state.leaving) showUnavailable(`Could not load repositories: ${err.message}`)
  }
}

boot()
