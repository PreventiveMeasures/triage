// Async statement shapes shared by the revision and objstore Handles. The
// `node:sqlite` driver is synchronous; these wrappers turn its sync throws
// (constraint violation, bind error, closed DB) into Promise rejections so
// callers can `await` / `.catch()` uniformly.

import { type StatementSync } from 'node:sqlite'

export type GetStmt<P extends unknown[], T> = { get: (...args: P) => Promise<T | undefined> }
export type AllStmt<P extends unknown[], T> = { all: (...args: P) => Promise<T[]> }
export type RunStmt<P extends unknown[]> = { run: (...args: P) => Promise<void> }

// `StatementSync` types params as the narrow `SQLInputValue`; widen so our
// generic `P` spreads. The driver still validates types at bind time.
type AnyStmt = {
  get: (...args: unknown[]) => unknown
  all: (...args: unknown[]) => unknown[]
  run: (...args: unknown[]) => unknown
}
function asAny(stmt: StatementSync): AnyStmt { return stmt as unknown as AnyStmt }

// `async` without `await` is the point: it turns a sync driver throw into a
// rejection instead of letting it escape the wrapper.
export function wrapGet<P extends unknown[], T>(stmt: StatementSync): GetStmt<P, T> {
  const s = asAny(stmt)
  // eslint-disable-next-line require-await
  return { get: async (...args: P) => s.get(...args) as T | undefined }
}
export function wrapAll<P extends unknown[], T>(stmt: StatementSync): AllStmt<P, T> {
  const s = asAny(stmt)
  // eslint-disable-next-line require-await
  return { all: async (...args: P) => s.all(...args) as T[] }
}
export function wrapRun<P extends unknown[]>(stmt: StatementSync): RunStmt<P> {
  const s = asAny(stmt)
  // eslint-disable-next-line require-await
  return { run: async (...args: P) => { s.run(...args) } }
}
