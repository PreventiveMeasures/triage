// Managed HTTP app and standalone boot. The combined launcher mounts this
// same app on e2e's listener; storage, routing and cleanup stay here.
import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { createOriginGate } from '../server-common/origin.ts'
import { managedStorageLines } from '../server-common/storage-log.ts'
import { runReapers, withReap, withScanSchedules } from '../server-common/reap.ts'
import { startServer } from '../server-common/standalone.ts'
import { initializeApp } from '../server-common/initialize.ts'
import { type ManagedConfig, loadManagedConfig } from './config.ts'
import type { ManagedDb } from './db.ts'
import { type ManagedHttpDeps, createManagedRequestHandler, scheduledTargetRunner } from './http.ts'
import { setNpmTarballCache } from './npm-loads.ts'
import { assembledReviewedDependencies } from './reviewed-dependencies.ts'
import { setNpmDocumentCache } from './npm-packages.ts'
import { type ScheduleRun, scanScheduleRunner } from './scan-schedule-runner.ts'
import { loadManagedStatic } from './static.ts'
import { openManagedStorage } from './storage.ts'
import { setCacheDir } from '@preventive/upstream/npm.js'

// Housekeeping runs on ordinary traffic too, including serverless instances
// without a timer or cron. Failed sweeps retry on later traffic after a minute.
const REAP_INTERVAL_MS = 3_600_000
const REAP_RETRY_MS = 60_000
// Due scan schedules are looked for this often, by a timer, or on serverless
// behind traffic besides the hourly cron (vercel.managed.json), and a run that
// left targets queued goes on after a minute.
const SCHEDULE_CHECK_MS = 5 * 60_000
const SCHEDULE_FOLLOW_MS = 60_000
// Within the serverless function's 300s.
const SERVERLESS_SCHEDULE_BUDGET_MS = 270_000
// Older team catalog summaries are dropped; one still asked for is worked out again.
const TEAM_APP_SUMMARY_KEPT_MS = 30 * 86_400_000

// Runs asked for (the cron's) and automatic ones, past SCHEDULE_CHECK_MS since
// the last, or SCHEDULE_FOLLOW_MS where it left targets queued or failed.
function scanScheduleRuns(deps: ManagedHttpDeps, signal: AbortSignal) {
  const { config, db, track, isShuttingDown } = deps
  const runner = scanScheduleRunner({ db, runTarget: scheduledTargetRunner(deps), signal })
  let nextAt = 0
  async function runScanSchedules(): Promise<ScheduleRun | { stopping: true }> {
    if (isShuttingDown()) return { stopping: true }
    nextAt = Date.now() + SCHEDULE_CHECK_MS
    const run = runner.run(config.serverless ? SERVERLESS_SCHEDULE_BUDGET_MS : Infinity)
    track(run)
    try {
      const done = await run
      if (done.more) nextAt = Date.now() + SCHEDULE_FOLLOW_MS
      return done
    } catch (err) {
      nextAt = Date.now() + SCHEDULE_FOLLOW_MS
      throw err
    }
  }
  async function automaticScanSchedules(): Promise<void> {
    if (isShuttingDown() || Date.now() < nextAt) return
    try { await runScanSchedules() } catch (err) { console.warn('managed: scan schedules failed:', err) }
  }
  // Serverless has no timer: its runs come behind traffic and from the cron.
  const timer = config.serverless ? null : setInterval(() => { void automaticScanSchedules() }, SCHEDULE_FOLLOW_MS)
  return { runScanSchedules, automaticScanSchedules, stopTimer: () => { if (timer) clearInterval(timer) } }
}

// Returns how many expired sessions were removed.
async function reapRows(db: Pick<ManagedDb, 'deleteExpiredSessions' | 'deleteTeamAppSummaries'>): Promise<number> {
  const now = Date.now()
  const [sessions] = await Promise.all([db.deleteExpiredSessions(now), db.deleteTeamAppSummaries(now - TEAM_APP_SUMMARY_KEPT_MS)])
  return sessions
}

// `ui: false` serves only the API: `out/` is never read.
type ManagedAppOptions = Partial<Pick<ManagedHttpDeps, 'next' | 'serverInfo' | 'isShuttingDown' | 'reviewedDependencies'>> & { ui?: boolean }

export async function createManagedApp(config: ManagedConfig, options: ManagedAppOptions = {}) {
  // Audits, npm tarballs and public packuments share the upstream cache
  // directory; bundle builds set it in their own worker.
  setCacheDir(config.upstreamCacheDir ?? false)
  setNpmTarballCache(config.upstreamCacheDir ?? null)
  setNpmDocumentCache(config.upstreamCacheDir ?? null)
  // Load the optional peer only for serverless managed deployments. Embedding
  // hosts can discard listener promises, so retain maintenance inside the app.
  const waitUntil = config.serverless ? (await import('@vercel/functions')).waitUntil : undefined
  // Only what the host registered before this call counts.
  const reviewedDependencies = assembledReviewedDependencies()
  const assembled = { ...options, ...reviewedDependencies ? { reviewedDependencies } : {} }
  return await initializeApp(rollback => assembleManagedApp(config, assembled, rollback, waitUntil))
}

async function assembleManagedApp(config: ManagedConfig, { ui = true, ...options }: ManagedAppOptions, rollback: AsyncDisposableStack, waitUntil?: (promise: Promise<unknown>) => void) {
  const storage = await openManagedStorage(config)
  const { db, avatarStore, reportStore, bundleStore, bundleCache, reportSourcesCache, prettyCache, npmCacheStorage, repositoryCodeStorage } = storage
  rollback.defer(() => db.close())
  const originGate = createOriginGate(config.host, config.trustProxyEnv)

  let shuttingDown = false
  const isShuttingDown = () => shuttingDown || options.isShuttingDown?.() === true
  const inFlight = new Set<Promise<unknown>>()
  function track(p: Promise<unknown>): void {
    inFlight.add(p)
    p.finally(() => inFlight.delete(p)).catch(() => {})
  }

  const serveStatic = ui ? loadManagedStatic(fileURLToPath(new URL('../out/', import.meta.url)),
    { indexOnly: options.next != null, scanServer: options.serverInfo?.deepviewScanServer ?? null }) : () => false
  const deps: ManagedHttpDeps = { ...options, config, db, avatarStore, reportStore, bundleStore, bundleCache, reportSourcesCache, prettyCache, npmCacheStorage,
    repositoryCodeStorage, originGate, serveStatic, ...(storage.uploadStore ? { uploadStore: storage.uploadStore } : {}), ...(waitUntil ? { waitUntil } : {}), isShuttingDown, track }
  const routeRequest = createManagedRequestHandler(deps)
  let cleanup: Promise<void> | undefined, nextCleanupAt = 0
  const maintenance = new AbortController()
  const { runScanSchedules, automaticScanSchedules, stopTimer } = scanScheduleRuns(deps, maintenance.signal)
  function reap(automatic = false): Promise<void> {
    if (cleanup) return cleanup
    if (isShuttingDown()) return Promise.resolve()
    const startedAt = Date.now()
    nextCleanupAt = startedAt + REAP_INTERVAL_MS
    let sessions = 0, uploads = 0
    cleanup = (async () => {
      const owner = automatic && config.serverless ? randomUUID() : null
      if (owner && !await db.claimMaintenanceLease(owner, startedAt, startedAt + Math.max(300_000, (config.storageEncryptionMigrateMaxMs ?? 0) + 60_000), config.storageEncryptionMigrate)) return false
      let succeeded = false
      try {
        await runReapers({
          sessions: async () => { sessions = await reapRows(db) },
          ...(storage.reapUploads ? { uploads: async () => { uploads = await storage.reapUploads!(maintenance.signal) } } : {}),
          ...('reapPrettyCopies' in storage ? { prettyCopies: () => storage.reapPrettyCopies(maintenance.signal) } : {}),
          ...('reapStorage' in storage ? { storage: () => storage.reapStorage(maintenance.signal) } : {}),
        })
        succeeded = true
        return true
      } finally {
        if (owner) await db.finishMaintenanceLease(owner, Date.now() + (succeeded ? REAP_INTERVAL_MS : REAP_RETRY_MS))
      }
    })().then(ran => {
      nextCleanupAt = Date.now() + REAP_INTERVAL_MS
      if (!ran) return
      return console.info(`managed-reaper: removed ${sessions} expired session(s), ${uploads} stale upload part(s) in ${Date.now() - startedAt}ms`)
    }, err => {
      nextCleanupAt = Date.now() + REAP_RETRY_MS
      throw err
    }).finally(() => { cleanup = undefined })
    track(cleanup)
    return cleanup
  }
  function automaticReap(): Promise<void> {
    if (isShuttingDown() || cleanup || Date.now() < nextCleanupAt) return Promise.resolve()
    return reap(true).catch(err => console.warn('managed-reaper: cleanup failed:', err))
  }
  async function handleRequest(req: Parameters<typeof routeRequest>[0], res: Parameters<typeof routeRequest>[1]): Promise<void> {
    // Register before routing can end the response, including when init()'s
    // listener is mounted in Fastify rather than using api/managed.ts.
    // On serverless, schedules too: a run can take minutes, so only the invocation waits for it.
    const pendingMaintenance = automaticReap(); if (waitUntil) waitUntil(Promise.all([pendingMaintenance, automaticScanSchedules()]))
    try { await routeRequest(req, res) }
    finally { await pendingMaintenance }
  }
  const gcTimer = config.serverless ? null : setInterval(() => {
    void automaticReap()
  }, REAP_INTERVAL_MS)
  rollback.defer(stop)

  function stop(): void {
    shuttingDown = true
    maintenance.abort()
    if (gcTimer) clearInterval(gcTimer)
    stopTimer()
  }

  async function close(): Promise<void> {
    stop()
    if (inFlight.size > 0) await Promise.allSettled([...inFlight])
    await db.close()
  }
  return { handleRequest, reap, runScanSchedules, isShuttingDown, stop, close }
}

export function logManagedStartup(config: ManagedConfig, server: Server, mode = 'managed'): void {
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : config.port
  console.log([
    `DeepView managed server (${mode}):`,
    `  HTTP: http://${config.host}:${port}/`,
    ...managedStorageLines(config),
  ].join('\n'))
}

export async function init(config = loadManagedConfig(), options: Pick<ManagedAppOptions, 'ui'> = {}): Promise<Server> {
  const app = await createManagedApp(config, options)
  const cron = { isShuttingDown: app.isShuttingDown }
  const server = createServer(withScanSchedules(withReap(app.handleRequest, { managed: app.reap }, cron), app.runScanSchedules, cron))
  let disposal: Promise<void> | undefined
  function dispose(): Promise<void> {
    if (!disposal) {
      app.stop()
      disposal = (async () => {
        try {
          if (server.listening) {
            await new Promise<void>((resolve, reject) => {
              server.close(err => { if (err) reject(err); else resolve() })
            })
          }
        } finally {
          try { await app.close() }
          finally {
            server.off('error', onError)
            server.off('close', onClose)
            server.off('listening', onListening)
          }
        }
      })()
    }
    return disposal
  }
  // Embedding hosts can await full cleanup even when they only copied the
  // request listener and never bound this server. Repeated disposal is safe.
  server[Symbol.asyncDispose] = dispose

  function onError(): void { onClose() }
  function onClose(): void {
    if (!disposal) void dispose().catch(err => { console.error('Managed server cleanup failed:', err) })
  }
  function onListening(): void { logManagedStartup(config, server) }
  server.on('error', onError)
  server.once('close', onClose)
  server.on('listening', onListening)
  return server
}

export async function start(): Promise<void> {
  const config = loadManagedConfig()
  const server = await init(config)
  startServer(server, config)
}

if (import.meta.main) await start()
