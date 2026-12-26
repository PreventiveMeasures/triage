// The legacy view hosts redirect to triage.space: silently with no local data, else through
// a modal to migrate or keep editing while they export.
import { hasAnyBundles, listFiles } from '#client/index.js'
import { openOriginMigrationDialog } from './lazy-dialogs.js'
import { showToast } from './toast.js'

const TARGET_URL = 'https://triage.space/'

// `pathPrefix` keeps other GitHub Pages projects on the same host out;
// `supportsSync` tailors the prompt (the github.io build has no sync).
const LEGACY_HOSTS = [
  { hostname: 'deepaudit.dev', pathPrefix: '/', supportsSync: true },
  { hostname: 'chalker.github.io', pathPrefix: '/deepview/', supportsSync: false },
]

function matchedHost() {
  return LEGACY_HOSTS.find((host) => location.hostname === host.hostname && location.pathname.startsWith(host.pathPrefix)) ?? null
}

// Keep in sync with client/triage.js (`TRIAGE_KEY`, `TRIAGE_PENDING_KEY`), client/state.ts
// (`REPO_URLS_KEY`) and client/workspaces.js (`STORAGE_KEY`). The triage keys exist only when
// non-empty; the repo URL map and the workspaces even empty.
const TRIAGE_KEYS = ['deepview.triage', 'deepview.triage.pending']
const REPO_URLS_KEY = 'deepview.repoUrls'
const WORKSPACES_KEY = 'deepview.workspaces'

// A failed probe (or corrupt JSON) counts as data throughout: a false positive costs a
// dialog, a false negative navigates away from data the user can't see yet.
function hasPersistedTriage() {
  try {
    if (TRIAGE_KEYS.some((key) => localStorage.getItem(key))) return true
    const raw = localStorage.getItem(REPO_URLS_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw)
    return Boolean(parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0)
  } catch {
    return true
  }
}

// Read raw, not through `listWorkspaces()`: secure storage isn't hydrated yet, and reads as
// empty. One the vault sealed doesn't parse, so it counts.
function hasPersistedWorkspaces() {
  try {
    const parsed = JSON.parse(localStorage.getItem(WORKSPACES_KEY) || '[]')
    return (parsed?.workspaces ?? parsed)?.length > 0
  } catch {
    return true
  }
}

// Triage on a report since deleted lingers under its finding id, so it
// counts; so do OPFS bundles, which have no automatic carry-across.
async function hasLocalData() {
  if (hasPersistedTriage() || hasPersistedWorkspaces()) return true
  try { if ((await listFiles()).length > 0) return true } catch { return true }
  // Directory entries, not `listBundles()`: this runs before the boot unlock
  // gate, and the encrypted `_meta.json` reads as `[]` while locked.
  try { return await hasAnyBundles() } catch { return true }
}

export async function runLegacyOriginCheck() {
  const host = matchedHost()
  if (!host) return false
  if (!(await hasLocalData())) {
    location.replace(TARGET_URL)
    return true
  }
  try {
    const { confirmed } = await openOriginMigrationDialog({ target: TARGET_URL, supportsSync: host.supportsSync })
    if (!confirmed) return false
  } catch (err) {
    // The dialog didn't load: leaving unasked would strand the data, so boot on
    // here. The next load asks again.
    console.warn('origin migration:', err)
    showToast(`This deepview build has moved to ${TARGET_URL}`)
    return false
  }
  location.assign(TARGET_URL)
  return true
}
