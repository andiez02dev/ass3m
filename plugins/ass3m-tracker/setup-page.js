import { UI_ICONS } from './icons.mjs'
import { button, element, icon } from './tracker-page.js'

const INSTALL_PATHS = [
  ['~/.orca/ass3m', 'runtime and model settings'],
  ['~/.agents/ass3m', 'role guides and templates'],
  ['~/.local/bin/ass3m', 'command'],
  ['~/.agents/skills and ~/.claude/skills', 'four skills for Codex and Claude Code']
]

// Orca refuses navigator.clipboard and new windows in plugin frames.
function copyText(text, onCopied) {
  const previousFocus = document.activeElement
  const field = element('textarea', 'sr-only')
  field.value = text
  document.body.append(field)
  field.select()
  const copied = document.execCommand('copy')
  field.remove()
  previousFocus?.focus()
  if (copied) onCopied?.()
}

function externalLink(url, label = url) {
  const link = element('a', 'setup-link', label)
  link.href = url
  link.addEventListener('click', event => {
    event.preventDefault()
    void orca.shell.openExternal(url).catch(() => {})
  })
  return link
}

function previewLines(setup) {
  const lines = (setup.kept || []).map(keptPath => element('p', 'muted',
    'Kept: your own ', element('code', 'mono', keptPath.split('/').at(-1)), ' skill in ',
    element('code', 'mono', keptPath.includes('/.claude/skills/') ? '~/.claude/skills' : '~/.agents/skills'),
    '. ASS3M’s version will not be installed there.'))
  if (setup.modelsKept) {
    lines.push(element('p', 'muted', 'Your model settings in ', element('code', 'mono', 'models.conf'), ' stay as they are.'))
  }
  if (setup.replaces) {
    lines.push(element('p', 'muted', 'Replaced files are saved in ', element('code', 'mono', '~/.ass3m-backups'), '.'))
  }
  return lines
}

function renderTools(tools, onCopy) {
  const missing = (tools || []).filter(t => !t.ok)
  if (!missing.length) return null
  const list = element('ul', 'setup-list')
  for (const tool of missing) {
    let detail
    if (tool.xcodeInstall) {
      detail = element('span', '', tool.label + ' needs Apple Command Line Tools: ',
        element('code', 'mono', tool.command))
    } else if (tool.required) {
      detail = element('span', '', tool.label + ' was not found or did not run. Required for Setup.')
    } else if (tool.id === 'git') {
      detail = element('span', '', 'Git was not found. New needs it.')
    } else if (tool.id === 'orchestration') {
      detail = element('span', '', 'Orca orchestration skill not found. Run: ',
        element('code', 'mono', tool.command), ' ',
        button('Copy command', () => copyText(tool.command, onCopy), { key: 'copy-skill-cmd' }))
    } else if (tool.url) {
      detail = element('span', '', tool.label + ' was not found on PATH. Install from ', externalLink(tool.url))
    } else {
      detail = element('span', '', tool.label + ' was not found.')
    }
    list.append(element('li', tool.required ? 'setup-tool bad' : 'setup-tool warn', detail))
  }
  return element('div', 'setup-block',
    element('h3', 'setup-sub', 'Tools'),
    list)
}

function renderMissingRoles(missingRoles) {
  if (!missingRoles?.length) return null
  const list = element('ul', 'setup-list')
  for (const item of missingRoles) {
    list.append(element('li', '',
      element('strong', '', item.role),
      ' — add to ', element('code', 'mono', '~/.orca/ass3m/models.conf'), ':',
      element('pre', 'setup-code mono', item.lines.join('\n'))))
  }
  return element('div', 'setup-block setup-warn',
    element('h3', 'setup-sub', 'Roles missing from your models.conf'),
    list)
}

function renderRemoveResult(result) {
  if (!result) return null
  const box = element('div', 'setup-block')
  if (result.savedModelsPath) {
    box.append(element('p', '', 'Saved your model settings to ', element('code', 'mono', result.savedModelsPath), '.'))
  }
  if (result.keptFiles?.length) {
    const ul = element('ul', 'setup-list')
    for (const file of result.keptFiles) ul.append(element('li', 'mono', file))
    box.append(element('p', '', result.removed ? 'Removed. These were kept:' : 'These were kept:'), ul)
  }
  if (result.updateBeforeRemove) {
    box.append(element('p', 'warn-text', 'To remove it too, press Set up ASS3M, then Remove.'))
  }
  return box.childNodes.length ? box : null
}

export function isSetupBlocking(setup) {
  if (['tools-missing', 'blocked'].includes(setup?.state)) return !setup.installed
  return ['legacy', 'migration-pending', 'missing', 'interrupted-install', 'interrupted-remove', 'interrupted-terminal'].includes(setup?.state)
}

export function renderUpdateNotice(setup, actions) {
  if (!setup || setup.state !== 'update') return null
  const same = setup.installedVersion === setup.packageVersion
  const have = setup.installedVersion ? 'You have ' + setup.installedVersion + '.' : 'You have an earlier version.'
  return element('section', 'setup-notice',
    icon(UI_ICONS.alert),
    element('div', 'setup-notice-body',
      element('strong', '', same ? 'Some ASS3M files are missing or changed. ' : 'ASS3M ' + setup.packageVersion + ' is ready to install. '),
      same ? 'Update puts them back.' : have, ...previewLines(setup)),
    button('Update ASS3M', () => actions.setupAction('install'), { className: 'btn primary sm', key: 'setup-update' }))
}

export function renderSetupCard(state, actions) {
  const { setup } = state
  if (!setup) return null

  if (['legacy', 'migration-pending'].includes(setup.state)) {
    return element('section', 'setup-card',
      element('h2', 'setup-title', setup.state === 'legacy' ? 'Check the previous installation in Terminal' : 'Finish migration in Terminal'),
      element('p', '', setup.message),
      button('Check again', () => actions.checkSetup(), { key: 'setup-check' }))
  }

  if (setup.state === 'unsupported') {
    if (setup.installed) return null
    const link = externalLink(setup.installGuideUrl || 'https://github.com/andiez02dev/ass3m#install', 'install guide')
    return element('section', 'setup-card',
      element('h2', 'setup-title', 'Set up ASS3M ' + setup.packageVersion),
      element('p', '', 'Setup from the plugin supports macOS for now. Follow the ', link, '.'))
  }

  if (setup.state === 'interrupted-install') {
    return element('section', 'setup-card',
      element('h2', 'setup-title', 'Resume ASS3M setup'),
      element('p', '', 'Setup stopped before it finished. Your previous files are saved.'),
      element('div', 'setup-actions',
        button('Resume setup', () => actions.setupAction('resume'), { className: 'btn primary', key: 'setup-resume' }),
        button('Check again', () => actions.checkSetup(), { key: 'setup-check' })))
  }

  if (setup.state === 'interrupted-remove') {
    return element('section', 'setup-card',
      element('h2', 'setup-title', 'Finish removing ASS3M'),
      element('p', '', 'Removing ASS3M stopped before it finished.'),
      renderRemoveResult(state.setupResult),
      element('div', 'setup-actions',
        button('Finish removing', () => actions.setupAction('remove', { confirmed: true }), { className: 'btn primary', key: 'setup-finish-remove' }),
        button('Check again', () => actions.checkSetup(), { key: 'setup-check' })))
  }

  if (setup.state === 'interrupted-terminal') {
    const intro = setup.fromCheckout
      ? 'An install from an ASS3M checkout stopped before it finished. In that checkout, run:'
      : 'An install started from a terminal stopped before it finished. Run this command to finish:'
    return element('section', 'setup-card',
      element('h2', 'setup-title', 'Finish terminal install'),
      element('p', '', intro),
      element('pre', 'setup-code mono', setup.resumeCommand),
      element('div', 'setup-actions',
        button('Copy command', () => copyText(setup.resumeCommand, () => actions.announce('Command copied.', 'neutral')), { className: 'btn primary', key: 'setup-copy-cmd' }),
        button('Check again', () => actions.checkSetup(), { key: 'setup-check' })))
  }

  if (setup.state === 'blocked') {
    return element('section', 'setup-card',
      element('h2', 'setup-title', 'Set up ASS3M ' + setup.packageVersion),
      element('p', 'warn-text', 'Setup did not change anything.'),
      element('pre', 'setup-code mono', setup.error || 'Installer refused.'),
      element('div', 'setup-actions',
        button('Check again', () => actions.checkSetup(), { className: 'btn primary', key: 'setup-check' })))
  }

  if (setup.state === 'missing' || setup.state === 'tools-missing') {
    const card = element('section', 'setup-card',
      element('h2', 'setup-title', 'Set up ASS3M ' + setup.packageVersion),
      setup.partial
        ? element('p', 'warn-text', 'An earlier Setup or Remove stopped before it finished, and some ASS3M files are still here.')
        : null,
      element('p', '', 'Setup copies these to your home folder. ' + (setup.partial
        ? 'Choose Set up ASS3M or Finish removing.'
        : 'Nothing changes until you press Set up ASS3M.')))

    const pathList = element('ul', 'setup-list')
    for (const [target, desc] of INSTALL_PATHS) {
      pathList.append(element('li', '', element('code', 'mono', target), ': ' + desc))
    }
    card.append(pathList)

    card.append(...previewLines(setup))
    card.append(
      element('p', 'muted', 'Your global AGENTS.md and CLAUDE.md files are not changed.'),
      element('p', 'muted', 'Works with local projects on this Mac. If you set CLAUDE_CONFIG_DIR, add the skills to that folder yourself.'),
      element('p', 'muted', 'Sign in to Claude Code and Codex before your first task.'))

    const toolsBlock = renderTools(setup.tools, () => actions.announce('Command copied.', 'neutral'))
    if (toolsBlock) card.append(toolsBlock)
    const removeBlock = renderRemoveResult(state.setupResult)
    if (removeBlock) card.append(removeBlock)

    const primary = button('Set up ASS3M', setup.blockedTools ? null : () => actions.setupAction('install'),
      { className: 'btn primary', key: 'setup-install' })
    card.append(element('div', 'setup-actions',
      primary,
      setup.partial
        ? button('Finish removing', () => actions.setupAction('remove', { confirmed: true }), { key: 'setup-finish-remove' })
        : null,
      button('Check again', () => actions.checkSetup(), { key: 'setup-check' })))
    return card
  }

  return null
}

export function renderSetupDetails(state, actions) {
  const { setup } = state
  if (!state.setupDetailsOpen || !['ready', 'update', 'linked'].includes(setup?.state)) return null
  const panel = element('section', 'setup-card setup-details')
  const head = element('div', 'setup-head',
    element('h2', 'setup-title', 'ASS3M ' + (setup.installedVersion || setup.packageVersion)),
    button('Close', () => actions.closeSetupDetails(), { key: 'setup-close' }))
  panel.append(head)

  if (setup.state === 'linked') {
    if (setup.deadLinks?.length) {
      const dead = setup.deadLinks[0]
      panel.append(
        element('p', 'warn-text', 'ASS3M is linked to ' + dead.target + ', which no longer exists. Restore that checkout, or remove the link ' + dead.path + '.'),
        element('div', 'setup-actions',
          button('Check again', () => actions.checkSetup(), { key: 'setup-check' })))
    } else {
      panel.append(element('p', '', 'ASS3M is managed by the checkout at ', element('code', 'mono', setup.checkout || ''), '. Update it there.'))
    }
    return panel
  }

  const toolsBlock = renderTools(setup.tools, () => actions.announce('Command copied.', 'neutral'))
  if (toolsBlock) panel.append(toolsBlock)
  const rolesBlock = renderMissingRoles(state.setupResult?.missingRoles)
  if (rolesBlock) panel.append(rolesBlock)
  const removeBlock = renderRemoveResult(state.setupResult)
  if (removeBlock) panel.append(removeBlock)

  if (setup.state === 'ready' || setup.state === 'update') {
    panel.append(element('p', 'muted', 'Press Remove before uninstalling the plugin from Orca, because Orca does not run cleanup on uninstall. If the plugin is already gone, reinstall it and press Remove.'))
    if (state.confirmRemove) {
      panel.append(element('div', 'setup-confirm',
        element('p', '', 'Remove ASS3M’s files? Files you changed and backups are kept. Changed model settings are saved in ~/.ass3m-backups. Open ASS3M tasks will lose their commands.'),
        element('div', 'setup-actions',
          button('Confirm remove', () => actions.setupAction('remove', { confirmed: true }), { className: 'btn danger', key: 'setup-confirm-remove' }),
          button('Cancel', () => actions.cancelRemove(), { key: 'setup-cancel-remove' }))))
    } else {
      panel.append(element('div', 'setup-actions',
        button('Remove ASS3M', () => actions.promptRemove(), { key: 'setup-remove' }),
        button('Check again', () => actions.checkSetup(), { key: 'setup-check' })))
    }
  }
  return panel
}
