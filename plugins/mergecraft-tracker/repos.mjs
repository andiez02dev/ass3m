const nonempty = value => typeof value === 'string' && value.trim().length > 0

export function repoOrder(a, b) {
  return (a.order ?? Infinity) - (b.order ?? Infinity) ||
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
}

function project(entries) {
  const ids = new Set()
  const duplicates = new Set()
  for (const entry of entries) {
    if (ids.has(entry?.id)) duplicates.add(entry?.id)
    ids.add(entry?.id)
  }
  const groups = new Map()
  for (const entry of entries) {
    const { id, displayName: name, kind, projectGroupId: group, projectGroupOrder: order } = entry ?? {}
    const identity = entry?.gitRemoteIdentity?.canonicalKey
    if (!nonempty(id) || duplicates.has(id) || typeof name !== 'string' ||
        !['git', 'folder'].includes(kind) || (group !== undefined && !nonempty(group)) ||
        (order !== undefined && !Number.isFinite(order)) || (identity !== undefined && !nonempty(identity))) continue
    const groupKey = group ? 'group:' + group : 'repo:' + id
    if (!groups.has(groupKey)) groups.set(groupKey, [])
    groups.get(groupKey).push({ id, name, kind, groupKey, order: order ?? null, identity: identity ?? null })
  }
  const repos = []
  for (const members of groups.values()) {
    members.sort(repoOrder)
    const folder = members.find(repo => repo.kind === 'folder')
    const sectionLabel = folder?.name ?? members[0].name + (members.length > 1 ? ' +' + (members.length - 1) : '')
    for (const repo of members) repos.push([repo.id, { ...repo, sectionLabel }])
  }
  return Object.fromEntries(repos)
}

export function createRepoInventory({ runCli, now = Date.now, onChange }) {
  let repos = {}
  let fetchedAt = null
  let due = 0
  let failures = 0
  let pending = false
  let disposed = false

  async function refresh() {
    if (disposed || pending || now() < due) return
    pending = true
    try {
      const { stdout } = await runCli(['repo', 'list', '--environment', 'local', '--json'])
      if (disposed) return
      const { ok, result } = JSON.parse(stdout)
      if (ok !== true || !Array.isArray(result?.repos) || result.truncated === true) throw Error('Incomplete inventory')
      repos = project(result.repos)
      fetchedAt = now()
      due = fetchedAt + 60000
      failures = 0
    } catch {
      if (disposed) return
      due = now() + [15, 30, 60, 120, 300][Math.min(failures++, 4)] * 1000
      if (fetchedAt === null) return
    } finally {
      pending = false
    }
    if (!disposed) onChange()
  }
  function snapshot() {
    if (fetchedAt === null || now() - fetchedAt >= 300000) return { state: 'unavailable', fetchedAt, repos: {} }
    return { state: failures ? 'stale' : 'available', fetchedAt, repos }
  }
  return { refresh, snapshot, dispose() { disposed = true } }
}
