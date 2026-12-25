// Values as GitHub's REST and GraphQL APIs answer them, as the repository
// readers keep them: any other value none.

export const MAX_NAME = 256
// A login of GitHub's: a user's, an organization's or a GitHub App's bot's.
export const LOGIN = /^[A-Za-z\d][A-Za-z\d-]{0,38}(?:\[bot\])?$/u
// A commit's or a blob's id.
export const SHA = /^[a-f\d]{40}$/u
export const isSha = (value: unknown): value is string => typeof value === 'string' && SHA.test(value)

// An ISO 8601 date in milliseconds since the epoch.
export const timeOf = (value: unknown) => {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isSafeInteger(at) ? at : null
}

// An account's, repository's or issue's id or number.
export const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

export const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0

// Trimmed and capped at `max` characters; null where empty.
export const nameOf = (value: unknown, max = MAX_NAME) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null

// An issue's, a pull request's or a commit's title.
export const titleOf = (value: unknown) => nameOf(value, 1000) ?? ''

// The branches or tags GitHub's REST API lists, each by its name and commit.
export const refCommits = (items: { name?: unknown; commit?: { sha?: unknown } }[]) => items.flatMap(item => typeof item?.name === 'string' && item.name
  && isSha(item.commit?.sha) ? [{ name: item.name, sha: item.commit.sha }] : [])
