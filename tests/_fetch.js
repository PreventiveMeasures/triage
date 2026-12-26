// fetch, answered by `route(url, init)`: a Response as it is, anything else
// as JSON. Returns the mock, to count its calls by.
export const answerFetch = (t, route) => t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
  const answer = await route(String(input.url ?? input), init)
  return answer instanceof Response ? answer : Response.json(answer)
})
