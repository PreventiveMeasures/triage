interface Recorded { ecosystem?: unknown; integrity?: unknown; directory?: unknown; name?: unknown; version?: unknown }
export function isDirectoryEcosystem(ecosystem: unknown): ecosystem is string
export function malformedDirectoryPackage(info: Recorded): boolean
export const MALFORMED_DIRECTORY_PACKAGE: string
export function isDirectoryPackage(info: Recorded | null | undefined): boolean
