// True if `encoding` (or `*`) is listed with a positive q-value. No q-value
// ordering: a wrong pick only costs a few percent of bytes.
export function acceptsEncoding(header: string, encoding: string): boolean {
  for (const part of header.split(',')) {
    const tokens = part.trim().split(';').map((s) => s.trim())
    const name = tokens[0]!.toLowerCase()
    if (name !== encoding && name !== '*') continue
    let q = 1
    for (const t of tokens.slice(1)) {
      const m = /^q=(\d*\.?\d+)$/iu.exec(t)
      if (m) q = Number(m[1])
    }
    if (q > 0) return true
  }
  return false
}
