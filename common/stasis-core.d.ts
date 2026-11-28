// Type declarations for `@exodus/stasis-core`, for the TypeScript consumers in
// this repository (server-managed/). The published package ships no types, so
// they are declared here — hand-written and deliberately partial: only the
// surface a TS file imports is declared.

declare module '@exodus/stasis-core/bundle-util' {
  // The `repo` a parsed package.json's `repository` names, by the rule Stasis
  // builds record a dependency's by; undefined where it names no GitHub one.
  export function packageRepo(json: unknown, rel?: string): { github: string, directory?: string } | undefined
}

declare module '@exodus/stasis-core/util' {
  // Whether a key of stasis.config.json's `entries` is a glob pattern.
  export function isGlobPattern(path: string): boolean
  // A glob pattern of `entries` as Stasis globs it; one holding a `.` or `..`
  // part but a leading `./` throws, `label` beginning its message.
  export function entryGlob(label: string, key: string): string
  // Whether `path` has a node_modules part.
  export function hasNodeModulesSegment(path: string): boolean
  // `items` sorted by their paths (`keyOf`'s), as Stasis sorts its files.
  export function sortedByPath<T>(items: Iterable<T>, keyOf?: (item: T) => string): T[]
}
