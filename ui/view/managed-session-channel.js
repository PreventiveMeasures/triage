// Tabs share the session cookie, so a sign-in or view-as in one silently
// changes the others' session. Each tab broadcasts a digest of the session it
// finds; one told of another re-probes its own. Public shares have no cookie.
const CHANNEL = 'deepview-managed-session'
let channel = null
let told = null
let heard = null
let heardCount = 0
let announcing = 0
const watchers = new Set()
const notifyWatchers = () => { for (const watcher of watchers) watcher() }

function opened() {
  if (!channel && typeof BroadcastChannel === 'function') {
    channel = new BroadcastChannel(CHANNEL)
    channel.addEventListener('message', event => {
      const mark = event.data?.mark
      if (typeof mark !== 'string') return
      heard = mark
      heardCount++
      if (told !== null && mark !== told) notifyWatchers()
    })
    // Node's would hold its process open; a browser's has no such method.
    channel.unref?.()
  }
  return channel
}

// The CSRF token tells a new sign-in from the same user's old one. Digested,
// lest the token travel; null where it can't be.
async function markOf(session) {
  if (!session) return 'signed-out'
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  const text = JSON.stringify([session.id, session.role, session.viewer?.id ?? null, session.csrfToken ?? null])
  return [...new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

// Where nothing was heard since this tab's probe was sent (`since`), its
// session is the newer and overrides; else another told before this tab told
// its own (its probe perhaps read the old cookie) is heeded once.
export async function announceManagedSession(session, since) {
  if (session?.publicShare) return
  const turn = ++announcing
  const mark = await markOf(session)
  if (turn !== announcing || mark === null || !opened()) return
  const first = told === null
  const over = since === heardCount && heard !== null && heard !== mark
  if (mark !== told || over) {
    told = mark
    // A BroadcastChannel reaches its own origin's tabs alone; it takes no target origin.
    // eslint-disable-next-line unicorn/require-post-message-target-origin
    channel.postMessage({ mark })
  }
  if (over) heard = mark
  else if (first && heard !== null && heard !== mark) notifyWatchers()
}

// Taken as a probe is sent.
export function heardManagedSessions() {
  return heardCount
}

// Whether the tab that told last told of another session than `session`, as
// when this tab's probe failed and kept the session it had.
export async function toldOtherThan(session) {
  if (heard === null || session?.publicShare) return false
  return heard !== await markOf(session)
}

// Opens the channel now, so watching before the first probe misses nothing.
export function watchManagedSessions(onOther) {
  opened()
  watchers.add(onOther)
  return () => { watchers.delete(onOther) }
}
