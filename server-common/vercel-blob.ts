// Shared optional Vercel Blob SDK boundary for both server modes.
import type { Readable } from 'node:stream'
import type { Buffer } from 'node:buffer'

// The parts of `@vercel/blob` (SDK v2) we use, typed here so the optional
// peer dependency needn't resolve for SQLite-only deployments.

type VercelBlobBody = Readable | Buffer | string | Blob | ArrayBuffer | ReadableStream<Uint8Array>
export type VercelBlobSdk = {
  BlobNotFoundError: new () => Error
  BlobPreconditionFailedError?: new () => Error
  put: (
    pathname: string,
    body: VercelBlobBody,
    options: {
      access: 'private' | 'public'
      addRandomSuffix?: boolean
      allowOverwrite?: boolean
      contentType?: string
      token?: string
      ifMatch?: string
      multipart?: boolean
      abortSignal?: AbortSignal
      cacheControlMaxAge?: number
    },
  ) => Promise<{ url: string; pathname: string }>
  head: (
    pathname: string,
    options?: { token?: string; abortSignal?: AbortSignal },
  ) => Promise<{ size: number; pathname: string; url: string; etag?: string; uploadedAt?: Date | string | number }>
  get: (
    pathname: string,
    options: {
      access: 'private' | 'public'
      token?: string
      useCache?: boolean
      headers?: Record<string, string>
      abortSignal?: AbortSignal
    },
  ) => Promise<{
    statusCode: 200 | 304
    stream: ReadableStream<Uint8Array> | null
    blob: { size: number | null; etag?: string; uploadedAt?: Date | string | number }
  } | null>
  copy: (
    fromPathname: string,
    toPathname: string,
    options: {
      access: 'private' | 'public'
      addRandomSuffix?: boolean
      allowOverwrite?: boolean
      token?: string
      contentType?: string
      cacheControlMaxAge?: number
    },
  ) => Promise<{ url: string; pathname: string }>
  del: (
    urlOrPathname: string | string[],
    options?: { token?: string; abortSignal?: AbortSignal; ifMatch?: string },
  ) => Promise<void>
  list: (options: {
    prefix?: string
    cursor?: string
    limit?: number
    mode?: 'expanded' | 'folded'
    token?: string
    abortSignal?: AbortSignal
  }) => Promise<{
    // Creation time, for the reaper's grace window; absent in `folded` mode.
    blobs: Array<{ pathname: string; size: number; uploadedAt?: Date | string | number }>
    folders?: string[]
    cursor?: string
    hasMore: boolean
  }>
}

// SDK errors keep `.name === 'Error'`, so check the class of the same lazily
// loaded SDK instance. Other failures must never masquerade as cache misses.
export function isNotFound(err: unknown, sdk: Pick<VercelBlobSdk, 'BlobNotFoundError'>): boolean {
  return err instanceof sdk.BlobNotFoundError
}

export async function loadVercelBlobSdk(): Promise<VercelBlobSdk> {
  // @ts-ignore optional peer dep: '@vercel/blob'
  return (await import('@vercel/blob')) as VercelBlobSdk
}
