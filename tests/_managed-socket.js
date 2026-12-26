// `handler` over a real socket, for what Node's HTTP does to an answer, such
// as its lengths and a HEAD's lack of a body.
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { cookieOf } from './_managed-server.js'

// Requests to it as `session`; it closes as the test ends.
export async function overSocket(t, handler, session) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve) }))
  const { port } = server.address()
  return async (path, method = 'GET', body = undefined, headers = {}) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { cookie: cookieOf(session), 'x-csrf-token': session.csrfToken, ...headers } })
    req.end(body)
    const [res] = await once(req, 'response')
    return { status: res.statusCode, headers: res.headers, bytes: await buffer(res) }
  }
}
