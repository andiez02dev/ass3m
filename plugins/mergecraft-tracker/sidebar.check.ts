import { defineCheck } from 'orca/testing'

export const task = {
  state: 'task',
  name: 'AND-34-tracker-right-sidebar',
  repo: 'mergecraft',
  branch: 'andiez02dev/AND-34-tracker-right-sidebar',
  ticket: 'AND-34',
  title: "ASS3M tab in Orca's right sidebar",
  stage: { label: 'Plan', position: 2 },
  phase: 'Planned',
  owner: false,
  next: 'Builder — prepare the tests',
  agents: [{ name: 'Builder', state: 'working', label: 'Working' }],
  review: null,
  qa: null
}
const lead = { name: 'Tech Lead', state: 'needs', label: 'Needs you' }

export const scenarios = {
  'owner-wait': { ...task, owner: true, next: 'Owner — approve this plan' },
  'agent-wait': { ...task, agents: [lead] },
  working: task,
  'long-names': { ...task, name: 'longworktree'.repeat(5), title: 'Review a long title in the right sidebar '.repeat(3).trim() },
  loading: { state: 'loading', name: 'api-login' },
  'no-task': { state: 'no-task', name: 'api-login' },
  unresolved: { state: 'unresolved', name: null, reason: 'Orca workspace list unavailable.' },
  tracker: { state: 'tracker', name: 'ASS3M' }
}

export default defineCheck(Object.fromEntries(Object.entries(scenarios).map(([name, model]) =>
  [name, { requests: { 'tracker.sidebar': model } }]
)))
