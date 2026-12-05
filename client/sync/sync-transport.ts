// The one `SocketTransport` shared by triage-sync and objstore, so both
// planes ride a single socket.

import { type SocketTransport, createSocketTransport } from './socket-transport.ts'

export type AuthenticationResolver = (context: { retry: boolean }) => Promise<string | null | undefined>

// Late-bound: installed at app boot, after the transport below is built.
let authenticationResolver: AuthenticationResolver | null = null

export function setSharedAuthResolver(fn: AuthenticationResolver | null): void {
  authenticationResolver = typeof fn === 'function' ? fn : null
}

const sharedTransport: SocketTransport = createSocketTransport({
  // triage-sync's `setServerUrl` fills this in; objstore never sets it.
  serverUrl: '',
  authResolver: (ctx) => authenticationResolver == null
    ? Promise.resolve(null)
    : authenticationResolver(ctx),
})

export function getSharedTransport(): SocketTransport {
  return sharedTransport
}
