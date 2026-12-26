// Anti-replay guard for REST mints (./rest-mint.ts), standing in for the WS
// connection nonce: rejects `ts` outside ±windowMs and repeated signatures.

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
  // signature → expiry (ms). Per-process, so multi-replica deploys admit one
  // replay per replica within the window: acceptable, as a mint only yields a
  // short-TTL token over ciphertext the relay can't read.
  const seen = new Map<string, number>()

  function admit(signature: string, ts: number, now: number = Date.now()): FetchMintVerdict {
    // Freshness first, so a stale/future request can't grow the set.
    if (!Number.isFinite(ts) || Math.abs(now - ts) > windowMs) return 'stale'
    // Map insertion order is nearly expiry order: an expired entry can wait behind
    // one from a clock running ahead, for at most windowMs.
    for (const [key, exp] of seen) {
      if (exp > now) break
      seen.delete(key)
    }
    if (seen.has(signature)) return 'replay'
    // Kept for as long as `ts` stays fresh, its last millisecond included.
    seen.set(signature, Math.max(now, ts) + windowMs + 1)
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
