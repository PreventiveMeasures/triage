// Backend selection is shared by standalone, combined and function entrypoints.
import { dirname } from 'node:path'
import { parseStorageKey } from '../server-common/storage-crypto.ts'
import { createBundleCache } from './bundle-cache.ts'
import { createPrettyCache, stalePrettyRemover } from './pretty-print.ts'
import { createReportSourcesCache } from './report-sources.ts'
import { openNeonManagedDb } from './db-neon.ts'
import type { ManagedConfig } from './config.ts'
import { createEncryptedObjectStorage } from './storage-encryption.ts'
import { createManagedStores } from './storage-stores.ts'
import { createDiskObjectStorage } from './object-storage-disk.ts'
import { openVercelObjectStorage } from './object-storage-vercel.ts'
import { migrateStorage, reapStorageUploads } from './storage-maintenance.ts'
import { createTeamWorkspaceStorage } from './team-workspace-storage.ts'

// Database-only callers (notably status) must not activate byte encryption.
export async function openManagedStorageDb(config: ManagedConfig) {
  const options = { triageHistoryLimit: config.triageHistoryLimit, storageEncryptionKey: parseStorageKey(config.storageEncryptionKey) }
  if (!config.neonUrl) return (await import('./db.ts')).openSqliteManagedDb(config.dbPath, options)
  // Serverless instances hold pooled connections only while an invocation lasts.
  const attachPool = config.serverless ? (await import('@vercel/functions')).attachDatabasePool : undefined
  return openNeonManagedDb(config.neonUrl, options, attachPool)
}

export async function openManagedStorage(config: ManagedConfig) {
  const key = parseStorageKey(config.storageEncryptionKey)
  if (config.storageEncryptionMigrate && !key) throw new Error('MANAGED_STORAGE_ENCRYPTION_MIGRATE requires MANAGED_STORAGE_ENCRYPTION_KEY')
  if (config.neonUrl && !config.blobToken) throw new Error('Managed Neon mode requires BLOB_READ_WRITE_TOKEN')
  if (config.serverless && !config.neonUrl) throw new Error('Serverless managed storage requires Neon')
  const db = await openManagedStorageDb(config)
  try {
    const raw = config.neonUrl ? await openVercelObjectStorage(config.blobToken!) : createDiskObjectStorage(dirname(config.dbPath))
    // Enable before exposing stores or token writers. Concurrent first starts
    // serialize activation in the database and validate the winning key.
    const enabled = key ? await db.getStorageEncryption() : null
    if (key && !enabled) {
      if (config.vercelPreview) throw new Error('Storage encryption must be enabled outside a Vercel preview deployment')
      await db.enableStorageEncryption()
    }
    const objects = await createEncryptedObjectStorage(raw, db, key, enabled)
    const storage = createManagedStores(objects, !config.neonUrl)
    // Move legacy team link uploads into encrypted SQL before serving catalogs.
    // The DB transaction commits first; a failed blob cleanup cannot lose links.
    for (const report of await db.listLegacyLinkReports()) {
      if (!key) throw new Error('Migrating managed link reports requires MANAGED_STORAGE_ENCRYPTION_KEY')
      let bytes
      try { bytes = await storage.reportStore.get(report.id) } catch (error) {
        if (!await db.getReport(report.id)) continue // another instance completed migration
        throw error
      }
      if (!bytes) {
        if (!await db.getReport(report.id)) continue
        throw new Error(`Missing legacy link report: ${report.id}`)
      }
      if (await db.migrateLinkReport(report.id, bytes.toString('utf8'))) {
        await storage.reportStore.delete(report.id).catch(error => console.warn('managed: legacy link cleanup failed:', error))
      }
    }
    const bundleCache = createBundleCache(storage.cacheStorage, db, storage.bundleStore)
    return { ...storage, db, uploadStore: config.neonUrl ? storage.uploadStore : undefined, bundleCache,
      reportSourcesCache: createReportSourcesCache(storage.reportSourcesStorage, db, storage.reportStore, storage.bundleStore, bundle => bundleCache.sourcemapEdges(bundle)),
      prettyCache: createPrettyCache(storage.cacheStorage, storage.npmCacheStorage, db, storage.bundleStore),
      reapPrettyCopies: stalePrettyRemover(storage.npmCacheStorage),
      async reapStorage(signal?: AbortSignal) {
        if (!config.storageEncryptionMigrate || signal?.aborted) return
        const state = await db.getStorageEncryption()
        if (state?.complete && state.cleanupComplete) return
        console.info('managed-storage-migration-start:', JSON.stringify({ migrated: state?.migrated, cursor: state?.cursor }))
        const result = await migrateStorage(raw, db, key!, { maxMs: config.storageEncryptionMigrateMaxMs, signal })
        console.info('managed-storage-migration:', JSON.stringify({
          complete: result.complete === 1, cleanupComplete: result.cleanupComplete === 1,
          migrated: result.migrated, cursor: result.cursor, retryAt: result.retryAt,
          failed: result.failures.length, cancelled: signal?.aborted === true,
        }))
      },
      // For the many instances of a serverless deployment: a lone server's memory serves it as well.
      ...(config.serverless && config.deploymentId && key ? { teamWorkspaceStorage: createTeamWorkspaceStorage(raw, db, key, config.deploymentId) } : {}),
      ...(config.neonUrl ? { reapUploads: (signal?: AbortSignal) => reapStorageUploads(raw, db, Date.now(), signal) } : {}),
    }
  } catch (err) {
    await db.close()
    throw err
  }
}
