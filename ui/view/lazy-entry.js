// A bundle loaded on first use; a runtime path leaves the import to the browser, beside the
// bundle. A failed module stays cached for the page's life, so a retry asks under a URL of
// its own (static servers ignore the query).
export function lazyEntry(path) {
  let promise = null
  let failures = 0
  const entry = {
    // The module once loaded, for callers that can't wait for it.
    module: null,
    load() {
      promise ??= import(failures ? `${path}?retry=${failures}` : path)
        .then(module => (entry.module = module), err => { promise = null; failures++; throw err })
      return promise
    },
  }
  return entry
}
