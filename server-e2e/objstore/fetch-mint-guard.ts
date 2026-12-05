// Anti-replay guard for the REST mint endpoint (./rest-mint.ts). The WS
// handshake binds a per-connection nonce; REST has no connection, so it binds
// a client timestamp and this guard supplies freshness (reject `ts` outside
// ±windowMs) plus dedup (each signature accepted at most once in the window).
//
// Entries share one TTL and Map keeps insertion order, so expired entries are
// always at the head; `maxEntries` caps the set as a flood backstop.
//
// Per-process: in a multi-replica deploy a captured request could be replayed
// once per replica within the window — acceptable, since a mint only yields a
// short-TTL token over ciphertext the relay can't read.

export type FetchMintVerdict = 'ok' | 'stale' | 'replay'

export type FetchMintGuard = {
  // `signature` is unique per (tag, res, ts), so it doubles as the dedup key.
  // `ts` is the client epoch-ms the signature commits to; `now` is injectable.
  admit: (signature: string, ts: number, now?: number) => FetchMintVerdict
  size: () => number
}

const DEFAULT_FETCH_MINT_WINDOW_MS = 60_000
const DEFAULT_FETCH_MINT_MAX_ENTRIES = 50_000

export function createFetchMintGuard(
  { windowMs = DEFAULT_FETCH_MINT_WINDOW_MS, maxEntries = DEFAULT_FETCH_MINT_MAX_ENTRIES }:
    { windowMs?: number; maxEntries?: number } = {},
): FetchMintGuard {
  // signature → expiry (ms)
  const seen = new Map<string, number>()

  function admit(signature: string, ts: number, now: number = Date.now()): FetchMintVerdict {
    // Freshness first, so a stale/future request can't grow the set.
    if (!Number.isFinite(ts) || Math.abs(now - ts) > windowMs) return 'stale'
    for (const [key, exp] of seen) {
      if (exp > now) break
      seen.delete(key)
    }
    if (seen.has(signature)) return 'replay'
    seen.set(signature, now + windowMs)
    // Dropping the oldest only shortens their dedup window (still freshness-gated).
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next().value
      if (oldest === undefined) break
      seen.delete(oldest)
    }
    return 'ok'
  }

  return { admit, size: () => seen.size }
}
