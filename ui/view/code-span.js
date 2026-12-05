// `text` as a markdown code span, so GitHub reads nothing inside it (an `@scope` stays a path, not a mention).
// The fence is one backtick longer than any run inside; a space pads text whose
// own backtick or space at an end would be taken for the fence's.
export function codeSpan(text) {
  if (!text) return text
  const fence = '`'.repeat(Math.max(0, ...[...text.matchAll(/`+/gu)].map(run => run[0].length)) + 1)
  const pad = /^`|`$/u.test(text) || (text.startsWith(' ') && text.endsWith(' ') && text.trim() !== '') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}
