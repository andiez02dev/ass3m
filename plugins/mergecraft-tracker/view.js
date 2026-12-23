const status = document.querySelector('#status')
let latest = 0

async function refresh() {
  const request = ++latest
  try {
    const snapshot = await orca.plugin.request('tracker.get')
    if (request === latest) {
      status.textContent = snapshot.note || (snapshot.rows.length ? 'Tracker tasks available.' : 'No ASS3M tasks yet.')
    }
  } catch {
    if (request === latest) status.textContent = 'ASS3M Tracker unavailable.'
  }
}

orca.plugin.on('tracker.changed', refresh)
void orca.document.get().catch(() => {})
void refresh()
