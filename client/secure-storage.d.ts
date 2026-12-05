// Hand-written types for `client/secure-storage.js`.

export const SECURE_KEYS: readonly string[]

export function getItem(key: string): string | null
export function setItem(key: string, value: string): Promise<void>
export function removeItem(key: string): Promise<void>

export function hydrate(): Promise<void>
export function hydrateKey(key: string): Promise<string | null>

export function onAfterHydrate(cb: () => void): () => void

export function drainWriteChain(): Promise<void>

export function mutate(
  key: string,
  updater: (current: string | null) => string | null | undefined | Promise<string | null | undefined>,
): Promise<void>

export function migrateToEncrypted(opts: {
  seal: (bytes: Uint8Array, aad: Uint8Array) => Promise<Uint8Array>,
}): Promise<void>

export function migrateToPlaintext(opts: {
  open: (bytes: Uint8Array, aad: Uint8Array) => Promise<Uint8Array>,
}): Promise<void>

export const __test__: {
  reset(): void,
}
