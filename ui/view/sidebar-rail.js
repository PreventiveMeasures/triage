// Two letters for a team or workspace in the collapsed sidebar: its first two
// words' initials, capitalized unless the name starts in lowercase, or a
// one-word name's first two letters as written ("platform review" → "pr").
export function railLetters(name) {
  const words = String(name ?? '').split(/[\s\-_/.]+/u).filter(Boolean)
  if (words.length < 2) return Array.from(words[0] ?? '').slice(0, 2).join('')
  const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join('')
  return /^\p{Ll}/u.test(initials) ? initials : initials.toUpperCase()
}
