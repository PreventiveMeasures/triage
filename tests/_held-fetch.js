// fetch, each request held until its test answers it: its `url` and `params`,
// its `signal`, and what settles it. Cancelling one settles nothing, as where
// its response is already in flight. What `answer` has a Response for is
// answered at once, and not among those held.
export function heldFetch(t, answer = () => null) {
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, { signal } = {}) => {
    const response = answer(url)
    if (response) return Promise.resolve(response)
    const request = { url, params: new URL(url, 'http://test').searchParams, signal, ...Promise.withResolvers() }
    requests.push(request)
    return request.promise
  })
  return requests
}
