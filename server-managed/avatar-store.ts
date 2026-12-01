// Shared avatar cache interface, implemented by storage-stores.ts.
import type { Buffer } from 'node:buffer'

export interface CachedAvatar {
  contentType: string
  bytes: Buffer
}

export interface AvatarStore {
  put(id: string, contentType: string, bytes: Buffer): Promise<void>
  get(id: string): Promise<CachedAvatar | null>
  delete(id: string): Promise<void>
}

// A GitHub account's avatar kept by its numeric id, not a user's: a GitHub
// App's (`app`) or an account's (`user`, an organization's too). Kept under a
// key no user's, a v4 UUID, can be (an app's `…-0000-<id>`, an account's
// `…-0001-<id>`), and fetched from where GitHub serves it.
export type GithubAvatar = 'app' | 'user'
export const githubAvatarKey = (kind: GithubAvatar, id: number | string) => `00000000-0000-0000-000${kind === 'app' ? 0 : 1}-${String(id).padStart(12, '0')}`
export const githubAvatarUrl = (kind: GithubAvatar, id: number | string) => `https://avatars.githubusercontent.com/${kind === 'app' ? 'in' : 'u'}/${id}`
