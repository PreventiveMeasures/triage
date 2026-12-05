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

// GitHub App (`app`) or account (`user`, organizations too) avatars, keyed by
// numeric id under a key no user's v4 UUID can be: `…-0000-<id>` / `…-0001-<id>`.
export type GithubAvatar = 'app' | 'user'
export const githubAvatarKey = (kind: GithubAvatar, id: number | string) => `00000000-0000-0000-000${kind === 'app' ? 0 : 1}-${String(id).padStart(12, '0')}`
export const githubAvatarUrl = (kind: GithubAvatar, id: number | string) => `https://avatars.githubusercontent.com/${kind === 'app' ? 'in' : 'u'}/${id}`
