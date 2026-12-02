export const PRETTY_VERSION: number
export function copyName(path: string, extension: string): string
export interface PrettyCopy { text: string; blank: number[]; runs?: [number, number][] }
export function prettyFormat(text: string, extension: string, path?: string): Promise<PrettyCopy | { error: 'unsupported' | 'unformattable' | 'pretty-mismatch' }>
