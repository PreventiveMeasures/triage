export const STASIS_CONFIG: string
export const MAX_STASIS_CONFIG_BYTES: number
export function configEntryKey(directory: string, entry: string): string | null
export type ConfigEntry = { entry: string; key: string; pattern: boolean }
export type ConfigEntries = { file: string; entries: ConfigEntry[]; unexpanded: string[] }
export function parseStasisConfig(text: string, directory?: string): ConfigEntries | null
export function namesEntry(config: ConfigEntries, path: string): boolean
export type ConfigListing = readonly { name: string; directory: boolean }[]
export function configEntries(config: ConfigEntries, list: (directory: string) => Promise<ConfigListing | null>): Promise<string[]>
export function namesLockfiles(text: string): boolean
