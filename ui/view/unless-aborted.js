// What `promise` settles to, or false where it fails or `signal`, if any, aborts first.
export function unlessAborted(promise, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const finish = value => { signal?.removeEventListener('abort', abort); resolve(value) }
    const abort = () => finish(false)
    signal?.addEventListener('abort', abort, { once: true })
    promise.then(finish, abort)
  })
}
