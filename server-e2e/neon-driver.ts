// A local path tests can `mock.module` (to PGlite) even where the optional peer
// dep isn't installed. `@ts-ignore`: `@ts-expect-error` is TS2578 once it is.
// @ts-ignore optional peer dep: '@neondatabase/serverless'
export * from '@neondatabase/serverless'
