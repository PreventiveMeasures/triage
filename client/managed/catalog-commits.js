// Out of session.js, which the file-length limit holds at 300 lines.

export function bundleCommitInfo(info) {
  if (typeof info?.sha !== 'string' || typeof info.github !== 'string' || !Array.isArray(info.tags)) return null
  const details = info.details
  const text = value => typeof value === 'string' ? value : null
  const time = value => Number.isSafeInteger(value) ? value : null
  return { sha: info.sha, github: info.github, tags: info.tags.filter(tag => typeof tag === 'string'),
    details: typeof details?.subject === 'string' ? { subject: details.subject, authorName: text(details.authorName),
      authorLogin: text(details.authorLogin), authoredAt: time(details.authoredAt), committedAt: time(details.committedAt) } : null }
}

// Null (an empty repository) is told apart from none told: only the latter waits on a read.
export function toldLastCommit(value) {
  if (value === null) return { lastCommit: null }
  if (typeof value?.sha !== 'string' || !/^[0-9a-f]{40,64}$/u.test(value.sha)) return {}
  const text = item => typeof item === 'string' ? item : null
  const whole = item => Number.isSafeInteger(item) ? item : null
  return { lastCommit: { sha: value.sha, subject: text(value.subject) ?? '', authorName: text(value.authorName), authorLogin: text(value.authorLogin),
    authorId: whole(value.authorId), committedAt: whole(value.committedAt), users: value.users != null && typeof value.users === 'object' ? value.users : {} } }
}

export function toldCommitWeeks(value) {
  if (value === null) return { commitWeeks: null }
  return Number.isSafeInteger(value?.since) && Array.isArray(value.counts) && value.counts.length === 52 && value.counts.every(count => Number.isSafeInteger(count) && count >= 0)
    ? { commitWeeks: { since: value.since, counts: value.counts } } : {}
}

export function toldStasisConfigs(value) {
  return Array.isArray(value) && value.every(path => typeof path === 'string' && path.split('/').at(-1) === 'stasis.config.json') ? { stasisConfigs: value } : {}
}
