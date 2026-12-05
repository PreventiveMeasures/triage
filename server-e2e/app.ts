#!/usr/bin/env node
// DeepView triage-sync relay server: WebSocket (or SSE+POST) front-end over a
// SQLite or Neon store. Canonical signature payloads are in ./sign.ts.
//
//   server → client  challenge            { nonce } — frame #0, per-socket,
//                                          bound into every subscribe signature
//   client → server  workspace-save       { workspaceTag, base, keyframe,
//                                          nonce, ciphertext, signature }
//   client → server  workspace-subscribe  { workspaceTag, from, signature } —
//                                          `from`: last applied revision id or null
//   client → server  ping                 — heartbeat; server replies pong
//   server → client  workspace-save-ack   { workspaceTag, base, id }
//   server → client  workspace-save-error { workspaceTag, base, reason } — sent
//                                          only after sig verify, so it only
//                                          reaches a legitimate seed holder
//   server → client  workspace-subscribed { workspaceTag, resources } — the
//                                          handshake-complete ack
//   server → client  workspace-state      { workspaceTag, revisions: [{ base,
//                                          id, keyframe, nonce, ciphertext,
//                                          signature }, ...] }
//
// Every signed message is verified against `workspaceTag` (a base64url Ed25519
// public key) before any state mutation; bad shapes / signatures drop
// silently. `nonce` and `ciphertext` are opaque to the server.
//
// A socket joins a tag's subscribers ONLY via a verified `workspace-subscribe`
// (which binds the per-connection challenge). `workspace-save` never attaches
// the sender: a replayed captured save would otherwise attach any connection
// as a silent mirror.

import { type WebSocket, WebSocketServer } from 'ws'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { errMsg, errStack } from './util.ts'
import type { PeerRegistry } from './peer.ts'
import { LOOPBACK_HOSTS, createOriginGate } from '../server-common/origin.ts'
import { withReap } from '../server-common/reap.ts'
import { initializeApp } from '../server-common/initialize.ts'
import { createHub } from './hub.ts'
import { createAuth } from './auth.ts'
import { createSyncHandlers } from './sync-handlers.ts'
import { WS_UPGRADE_PATH, createHttpServer } from './http.ts'
import { installWsServer } from './ws-server.ts'
import { SSE_OPEN_PATH, installSseServer } from './sse-server.ts'
import type { ServerInfo } from '../common/server-info.ts'
import { createLifecycle } from './lifecycle.ts'
import { type Config, loadConfig } from './config.ts'
import { type Handle, openDb } from './db.ts'
import { openNeonDb } from './db-neon.ts'
import { initObjstore } from './objstore/init.ts'
import { type Handle as ObjstoreHandle, listLive, objectMetaWire, openObjstore } from './objstore/store.ts'
import { openNeonObjstore } from './objstore/store-neon.ts'
import { openVercelBlobBackend } from './objstore/blob-vercel.ts'
import {
  type NeonClientCtor, type PubSub,
  createNeonPubSub, createNoopPubSub,
} from './pubsub.ts'
import { createBusReceiver } from './bus-receiver.ts'
import { e2eStorageLines } from '../server-common/storage-log.ts'

// Each embedding gets its own stores, transports, timers and shutdown state.
// `ui: false` serves only the API (see ./http.ts).
export async function createE2eApp(config = loadConfig(), { ui = true }: { ui?: boolean } = {}) {
  return await initializeApp(rollback => assembleE2eApp(config, ui, rollback))
}

async function assembleE2eApp(config: Config, ui: boolean, rollback: AsyncDisposableStack) {
  const {
    port, host, dbPath, objstoreDir, reapIntervalMs, reapDisabled, maxInflightPerSocket, debug,
    neonUrl, blobToken, tokenSecret, password, trustProxyEnv,
  } = config

  const { trustProxy, isOriginAllowed } = createOriginGate(host, trustProxyEnv)

  // `socket.send` never pushes back, so a slow / blackholed peer on a busy
  // workspace could pin many MB of broadcasts; the hub terminates it past this.
  const MAX_BUFFERED_BYTES = 16 * 1024 * 1024
  const peers: PeerRegistry = new WeakMap()
  // Idle-body timeout for REST bodies (slow-loris guard).
  const REST_PUT_IDLE_TIMEOUT_MS = 30_000
  // Server-driven WS ping sweep. Client-side pings can't reclaim the FD of a
  // client that wandered off (killed tab, NAT timeout, hostile idler); a dead
  // socket survives at most ~2 intervals.
  const HEARTBEAT_INTERVAL_MS = 30_000

  // Neon (an e2e database URL) pairs with Vercel Blob bytes, since local-FS
  // bytes can't back a multi-replica deployment; otherwise SQLite + local FS.
  // The Neon / Vercel modules load their optional peer deps lazily.
  let pubsub: PubSub = createNoopPubSub()
  let handle: Handle
  let objstoreHandle: ObjstoreHandle
  if (neonUrl) {
    if (!blobToken) {
      throw new Error([
        'DATABASE_URL or E2E_DATABASE_URL is set but BLOB_READ_WRITE_TOKEN is not.',
        'The Neon DB plane requires the Vercel Blob byte plane (local-FS bytes cannot back a multi-replica deployment).',
        'Set BLOB_READ_WRITE_TOKEN to your Vercel Blob R/W token, or unset the e2e database URL to fall back to SQLite + local FS.',
      ].join('\n'))
    }
    if (!tokenSecret) {
      throw new Error([
        'DATABASE_URL or E2E_DATABASE_URL is set but OBJSTORE_TOKEN_SECRET is not.',
        'Multi-replica deployments need a shared HMAC secret so REST bearer tokens minted on one replica validate on any other.',
        'Generate one with: node -e \'console.log(require("crypto").randomBytes(32).toString("base64"))\'',
      ].join('\n'))
    }
    // Behind a load balancer the same-origin gate needs X-Forwarded-Host, or
    // every browser request is a silent 403. `TRUST_PROXY=0` acknowledges a
    // container that really terminates TLS itself.
    if (!trustProxy && !LOOPBACK_HOSTS.has(host) && trustProxyEnv !== '0' && trustProxyEnv !== 'false') {
      throw new Error([
        `DATABASE_URL or E2E_DATABASE_URL is set and HOST=${host} is not loopback, but TRUST_PROXY is not enabled.`,
        'Browser requests through a load balancer / TLS terminator will be rejected by the same-origin gate (all 403).',
        'Set TRUST_PROXY=1 to honour X-Forwarded-Host / X-Forwarded-Proto from the upstream proxy.',
        'Set TRUST_PROXY=0 if you really terminate TLS in the container without X-Forwarded-* headers (no proxy).',
      ].join('\n'))
    }
    // Through ./neon-driver.ts so tests can swap in a PGlite-backed shim.
    const { Client } = (await import('./neon-driver.ts')) as unknown as { Client?: NeonClientCtor }
    if (!Client) {
      throw new Error([
        'DATABASE_URL or E2E_DATABASE_URL is set but the @neondatabase/serverless Client export is not available.',
        'Cross-instance broadcasts require the WebSocket-based Client (the HTTP `neon()` callable cannot LISTEN).',
        'Reinstall the peer dep: pnpm add @neondatabase/serverless',
      ].join('\n'))
    }
    // Creating the bus doesn't connect it; start() runs once handlers and
    // teardown are installed.
    pubsub = createNeonPubSub({
      newClient: () => new Client(neonUrl),
      debug,
    })
    handle = await openNeonDb(neonUrl)
    rollback.defer(() => handle.close())
    const blob = await openVercelBlobBackend({ token: blobToken })
    objstoreHandle = await openNeonObjstore(neonUrl, blob)
  } else {
    const sqliteHandle = openDb(dbPath)
    handle = sqliteHandle
    rollback.defer(() => handle.close())
    objstoreHandle = openObjstore(sqliteHandle.db, objstoreDir)
  }
  rollback.defer(() => pubsub.stop())

  // The password gate applies only to the first action on a never-seen tag;
  // a row in either plane (revision or objstore object) establishes it.
  async function workspaceExists(tag: string): Promise<boolean> {
    if (await handle.headFor.get(tag)) return true
    const c = await objstoreHandle.countLive.get(tag)
    return (c?.c ?? 0) > 0
  }

  const { send, broadcast, subscribe, unsubscribeAll, broadcastLocalRaw, pauseBroadcasts } =
    createHub({ peers, maxBufferedBytes: MAX_BUFFERED_BYTES, debug })
  const { requiresAuth, passwordConfigured, handleAuthenticate, sendUnauthorized } =
    createAuth({ peers, password, send, debug })

  const getNonce = (socket: WebSocket): string | undefined => peers.get(socket)?.challenge
  const publishRevision = (tag: string, revisionId: string): void => {
    pubsub.publish({ kind: 'rev', tag, id: revisionId })
  }
  const publishObjPut = (tag: string, resourceTag: string): void => {
    pubsub.publish({ kind: 'objput', tag, res: resourceTag })
  }
  const publishObjDeleted = (tag: string, resourceTag: string, version: number, incarnation: string): void => {
    pubsub.publish({ kind: 'objdel', tag, res: resourceTag, ver: version, incarnation })
  }

  const { handleSave, handleSaveRest, handleSubscribe, sendSaveError } = createSyncHandlers({
    handle, send, broadcast, publishRevision, subscribe, getNonce, pauseBroadcasts,
    requiresAuth, passwordConfigured, sendUnauthorized, workspaceExists,
    // Wired here, where both handles exist, so sync-handlers stays decoupled
    // from the objstore store type.
    objstoreResources: async (tag) => (await listLive(objstoreHandle, tag)).map(objectMetaWire),
    debug,
  })

  const { handlers: objstore, restDeps: objstoreRestDeps, reap, startupReap, stopReaper } = initObjstore({
    handle: objstoreHandle, reapIntervalMs, reapDisabled,
    send, broadcast, publishObjPut, publishObjDeleted,
    getNonce, debug,
    // New-workspace gate for objstore-put-begin, called after sig verify so
    // `unauthorized` only reaches a legitimate signer. `true` denies.
    authGate: async (socket, tag) => requiresAuth(socket) && !await workspaceExists(tag),
    sendUnauthorized,
    // A REST request can never be operator-authorized, so the gate collapses
    // to "password configured AND workspace new"; a deny routes the client to
    // its in-band WS put-begin.
    restPutGate: async (tag) => passwordConfigured && !await workspaceExists(tag),
    // Omitted → initObjstore mints a per-process secret (single-replica only).
    ...(tokenSecret ? { tokenSecret } : {}),
  })
  rollback.defer(stopReaper)

  // 4 MiB leaves headroom above MAX_CIPHERTEXT_LEN (2 MiB) for the envelope.
  // The `ws` default (100 MiB) would let any unauthenticated peer make us
  // parse that much before the signature check drops the frame.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
  rollback.defer(() => new Promise<void>(resolve => { wss.close(() => resolve()) }))

  const { track, isShuttingDown, install: installLifecycle } = createLifecycle()

  // Advertised on every sync connection (right after the challenge) and at
  // GET /api/config.
  const SERVER_INFO: ServerInfo = { mode: 'e2e', managed: null, ...(config.deepviewScanServer ? { deepviewScanServer: config.deepviewScanServer } : {}),
    ...(config.githubNewIssueLabels ? { githubNewIssueLabels: config.githubNewIssueLabels } : {}) }

  // Shared by the WS plane and the SSE+POST fallback: one dispatcher for both.
  const peerConnectionDeps = {
    peers, serverInfo: SERVER_INFO, send, unsubscribeAll,
    handleSave, handleSubscribe, handleAuthenticate, sendSaveError, objstore,
    track, isShuttingDown, maxInflightPerSocket, debug,
  }

  const sseServer = installSseServer({
    peerDeps: peerConnectionDeps, isShuttingDown,
    maxSessions: 1024,
    // Mirrors the WS `maxPayload`.
    maxBodyBytes: 4 * 1024 * 1024,
    debug,
  })
  rollback.defer(() => clearInterval(sseServer.keepaliveTimer))

  const httpServer = createHttpServer({
    wss, restDeps: objstoreRestDeps, sseServer, serverInfo: SERVER_INFO, isOriginAllowed,
    isShuttingDown, track, handleSaveRest, ui,
    restPutIdleTimeoutMs: REST_PUT_IDLE_TIMEOUT_MS, debug,
  })
  const requestHandler = httpServer.listeners('request')[0]!
  // Export the domain handler so combined mode installs one top-level reap route.
  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => { requestHandler.call(httpServer, req, res) }
  httpServer.removeListener('request', requestHandler)
  httpServer.on('request', withReap(handleRequest, { e2e: reap }, { isShuttingDown }))

  const { heartbeatTimer } = installWsServer({
    wss, heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
    ...peerConnectionDeps,
  })
  rollback.defer(() => clearInterval(heartbeatTimer))

  httpServer.on('listening', () => {
    // The actually bound port, so a `PORT=0` boot logs the OS-assigned one.
    const addr = httpServer.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : port
    console.log([
      'DeepView triage-sync server:',
      `  WebSocket: ws://${host}:${boundPort}${WS_UPGRADE_PATH}`,
      `  SSE fallback: http://${host}:${boundPort}${SSE_OPEN_PATH}`,
      `  Object API: http://${host}:${boundPort}/api/objstore/{workspaceTag}/{resourceTag}`,
      ...e2eStorageLines(config),
    ].join('\n'))
  })

  const onBusMessage = createBusReceiver({
    handle, objstoreHandle, broadcastLocalRaw, debug,
  })

  // Not awaited: start() resolves only after the first successful connect and
  // retries forever, so awaiting would turn a transient Neon hiccup at boot
  // into a server that never binds. Publishes during the down window drop.
  void pubsub.start(onBusMessage).catch((err) => {
    console.warn('pubsub: startup error:', errStack(err))
  })

  // An app sharing this HTTP listener joins the same graceful shutdown.
  const shutdownHooks: Array<() => Promise<void>> = []
  function onShutdown(close: () => Promise<void>): void { shutdownHooks.push(close) }

  // Runs after the in-flight drain (see lifecycle.ts).
  const closeDb = async (): Promise<void> => {
    for (const close of shutdownHooks) {
      try { await close() } catch (err) { console.warn('Shared app close error:', errMsg(err)) }
    }
    // Stop the bus first: it drains its handlers, which still read the DB.
    try { await pubsub.stop() } catch (err) { console.warn('pubsub close error:', errMsg(err)) }
    // objstoreHandle has no close(): SQLite shares this DatabaseSync and
    // Neon has no persistent connection.
    try { await handle.close() } catch (err) { console.warn('DB close error:', errMsg(err)) }
  }
  installLifecycle({
    httpServer, wss, heartbeatTimer, stopReaper,
    sseSessions: sseServer.sessions,
    sseKeepaliveTimer: sseServer.keepaliveTimer,
    closeDb,
  })

  // Bind only after the startup orphan sweep, so a fresh boot never serves
  // tags with residue from a prior crash. `startupReap` never rejects.
  await startupReap

  return { httpServer, wss, isShuttingDown, reap, handleRequest, onShutdown }
}
