// Single import indirection for the optional `@neondatabase/serverless` peer
// dep. node:test's `mock.module` can only intercept a specifier it can
// resolve, and a SQLite-only checkout doesn't install the peer dep; this
// local path always resolves, so tests mock it to swap in PGlite.
//
// `@ts-ignore` rather than `@ts-expect-error`: when the peer dep IS installed
// the directive would be unused (TS2578) and break the operator's tsc.
// @ts-ignore optional peer dep: '@neondatabase/serverless'
export * from '@neondatabase/serverless'
