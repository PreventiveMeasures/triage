export const PRETTY_VERSION: number
export interface PrettyCopy { text: string; blank: number[] }
export function prettyFormat(text: string, extension: string): Promise<PrettyCopy | { error: 'unsupported' | 'unformattable' | 'pretty-mismatch' }>
