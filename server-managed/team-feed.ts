import type { ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { ManagedHttpDeps } from './http.ts'
import type { StoredUser, TeamReportAccessSnapshot } from './db.ts'
import { TeamReportsError, annotationRevisionDigest, teamAnnotationRevision, teamSnapshotKey, teamWorkspaceAnnotationKeys } from './team-reports.ts'
import type { TeamAnnotationKeys } from './annotation-scope.ts'
import type { WorkspaceShareFeedState } from './workspace-shares.ts'

// Short database reads work across instances without pinning a Neon connection.
// All polling belongs to the awaited request; nothing runs after it completes.
const TEAM_FEED_POLL_MS = 3_000
export const TEAM_FEED_LIFETIME_MS = 240_000 // below the configured Vercel 300s
const HEARTBEAT_MS = 15_000

type FeedOptions = { pollMs?: number; lifetimeMs?: number }
type Publish = (event: 'teams' | 'triage', revision: string | undefined) => boolean

// Public capabilities remain scoped to their single shared workspace.
export async function serveTeamFeed(res: ServerResponse, deps: ManagedHttpDeps,
  snapshot: TeamReportAccessSnapshot, recheck: () => Promise<void>,
  options: FeedOptions & { readState?: () => Promise<WorkspaceShareFeedState | null> } = {}): Promise<void> {
  let wanted: TeamAnnotationKeys | undefined
  let previous: WorkspaceShareFeedState | undefined
  const sameAccess = (a: WorkspaceShareFeedState, b?: WorkspaceShareFeedState) => a.grant === b?.grant && a.catalog === b.catalog
  const readState = async () => {
    const state = await options.readState!()
    if (!state) throw new TeamReportsError(404, 'workspace-changed')
    return state
  }
  await serveFeed(res, deps, async publish => {
    const state = options.readState ? await readState() : undefined
    // The first poll still compares the full snapshot loaded before the stream.
    // Unchanged polls validate the live grant without reading report catalogs.
    if (state && sameAccess(state, previous)) {
      if (state.annotations === previous!.annotations) return
    } else await recheck()
    wanted ??= await teamWorkspaceAnnotationKeys(deps.db, deps.reportStore, snapshot)
    const triage = await deps.db.getAnnotationRevision(wanted.keys, wanted.ids)
    const after = options.readState ? await readState() : undefined
    if (!after || !sameAccess(after, state)) await recheck()
    publish('triage', triage)
    // A write during the read must remain pending for the following poll.
    if (after?.annotations === state?.annotations) previous = after
  }, options)
}

// Membership and content notifications cover all of the user's teams. Only
// the focused team needs report parsing or annotation reads; null is the
// catalog-only subscription used on landing and management pages.
export async function serveUserTeamFeed(res: ServerResponse, deps: ManagedHttpDeps,
  sessionId: string, user: StoredUser, teamId: string | null, options: FeedOptions & { reportId?: string | null } = {}): Promise<void> {
  let visibilityKey: string | undefined, wanted: TeamAnnotationKeys = { keys: [], ids: [] }
  let focused: TeamReportAccessSnapshot | undefined
  let previousState: { catalog: number; annotations: number } | undefined
  const checkUser = (current: { user: Pick<StoredUser, 'id' | 'role'> } | null) => {
    if (!current) throw new TeamReportsError(401, 'unauthenticated')
    if (current.user.id !== user.id || current.user.role !== user.role || current.user.role === 'none') {
      throw new TeamReportsError(403, 'access-changed')
    }
  }
  await serveFeed(res, deps, async publish => {
    const state = await deps.db.getFeedState(sessionId, Date.now())
    checkUser(state)
    if (state!.catalog === previousState?.catalog && (!teamId || state!.annotations === previousState?.annotations)) return
    if (teamId && focused !== undefined && state!.catalog === previousState?.catalog) {
      // Annotation changes cannot change visibility. Read only this workspace's
      // IDs, then fence against concurrent access/content changes before sending.
      const triage = await teamAnnotationRevision(deps.db, focused, wanted)
      const after = await deps.db.getFeedState(sessionId, Date.now())
      checkUser(after)
      if (after!.catalog !== state!.catalog) return
      publish('triage', triage)
      if (after!.annotations === state!.annotations) previousState = state!
      return
    }
    const catalog = await deps.db.getUserTeamFeedSnapshot(sessionId, Date.now())
    checkUser(catalog)
    // The session read again after the catalog, as the catalog is published
    // next: one statement, as the poll's own check is.
    checkUser(await deps.db.getFeedState(sessionId, Date.now()))
    // Publish catalog state before loading any report blobs. A slow or broken
    // focused report must not hide membership/content changes from the client.
    if (!publish('teams', catalog!.revision)) return
    if (!teamId) {
      // A mutation during the snapshot must cause a fresh read next poll.
      const current = await deps.db.getFeedState(sessionId, Date.now())
      checkUser(current)
      if (current!.catalog === state!.catalog) previousState = state!
      return
    }
    let triage: string | undefined
    const snapshot = await deps.db.getTeamReportAccessSnapshot(sessionId, Date.now(), teamId, options.reportId)
    if (!snapshot) throw new TeamReportsError(401, 'unauthenticated')
    checkUser(snapshot)
    const key = teamSnapshotKey(snapshot)
    if (key !== visibilityKey) {
      try {
        wanted = snapshot.teamId ? await teamWorkspaceAnnotationKeys(deps.db, deps.reportStore, snapshot) : { keys: [], ids: [] }
        visibilityKey = key
      } catch {
        // Missing, malformed or temporarily unavailable blobs only suspend
        // triage. Retry visibility on the next poll, even for the same key.
        publish('triage', undefined)
        return
      }
    }
    // As GET /api/teams/:id/annotations answers it, so that a client holding
    // that answer knows this tells nothing new.
    if (snapshot.teamId) triage = await teamAnnotationRevision(deps.db, snapshot, wanted)
    const current = await deps.db.getTeamReportAccessSnapshot(sessionId, Date.now(), teamId, options.reportId)
    // A concurrent access/content change discards only the annotation read.
    checkUser(current)
    if (!current || teamSnapshotKey(current) !== key) return
    publish('triage', triage)
    focused = snapshot.teamId ? snapshot : undefined
    const after = await deps.db.getFeedState(sessionId, Date.now())
    checkUser(after)
    if (after!.catalog === state!.catalog && after!.annotations === state!.annotations) previousState = state!
  }, { ...options, triageRevision: true })
}

// With `triageRevision`, a triage event tells its revision's digest, as the
// focused team's annotations answer it; else none, as a public share's.
async function serveFeed(res: ServerResponse, deps: ManagedHttpDeps, read: (publish: Publish) => Promise<void>,
  { pollMs = TEAM_FEED_POLL_MS, lifetimeMs = TEAM_FEED_LIFETIME_MS, triageRevision = false }: FeedOptions & { triageRevision?: boolean }): Promise<void> {
  const controller = new AbortController()
  const close = () => controller.abort()
  res.once('close', close)
  const deadline = setTimeout(close, lifetimeMs)
  const stopped = () => controller.signal.aborted || res.destroyed || deps.isShuttingDown()
  // Notifications carry no annotation bodies, finding IDs, or global cursors:
  // opaque revisions let clients reuse an identical REST snapshot, and every
  // connection still confirms current access, including after reconnects.
  function write(frame: string): boolean {
    if (stopped()) return false
    if (res.write(frame)) return true
    // Slow consumers reconnect and read current state; never queue a backlog.
    res.destroy()
    return false
  }
  try {
    if (stopped()) return
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'private, no-store, no-transform', 'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
    res.flushHeaders()
    let heartbeat = Date.now()
    const previous = new Map<string, string>()
    const publish: Publish = (event, revision) => {
      if (stopped()) return false
      if (revision === undefined) { previous.delete(event); return true }
      if (revision === previous.get(event)) return true
      const data = event === 'teams' ? JSON.stringify({ revision }) : triageRevision ? JSON.stringify({ revision: annotationRevisionDigest(revision) }) : '{}'
      if (!write(`event: ${event}\ndata: ${data}\n\n`)) return false
      previous.set(event, revision)
      heartbeat = Date.now()
      return true
    }
    while (!stopped()) {
      if (deps.db.withRequest) await deps.db.withRequest(() => read(publish))
      else await read(publish)
      if (stopped()) break
      if (Date.now() - heartbeat >= HEARTBEAT_MS) {
        if (!write(': keepalive\n\n')) break
        heartbeat = Date.now()
      }
      await delay(pollMs, undefined, { signal: controller.signal }).catch(error => {
        if (!controller.signal.aborted) throw error
      })
    }
  } catch (error) {
    if (!res.headersSent) throw error
    if (error instanceof TeamReportsError) write('event: close\ndata: {}\n\n')
    else if (!stopped()) throw error
  } finally {
    clearTimeout(deadline)
    res.off('close', close)
    if (res.headersSent && !res.destroyed) res.end()
  }
}
