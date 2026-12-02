import { npmMalwareAdvisory } from '../risk/npm/malware.js'

// Drafts published in one request at most (POST /api/npm/reviews/publish).
export const MAX_PUBLISHED_REVIEWS = 200

export const REVIEW_VERDICTS = {
  accept: 'Accept',
  'accept-with-nits': 'Accept with nits (non-blocking)',
  'request-changes': 'Request changes',
  reject: 'Reject',
}
// The verdicts that pass a version.
export const ACCEPTING = new Set(['accept', 'accept-with-nits'])

// Keep non-text files in the diff and its denominator. Verdicts for them are
// disabled for now, including when either side of a change is non-text.
export function isReviewableFile(before, after) {
  return [before, after].every(content => content === undefined || typeof content === 'string')
    && [before, after].some(content => typeof content === 'string')
}

// Publication saves all changed paths and their non-text subset. Null means
// an older snapshot without type evidence: it cannot certify full coverage.
export function summarizeReview(entries, files, nonTextFiles = []) {
  const verdicts = Object.keys(REVIEW_VERDICTS)
  const excluded = new Set(nonTextFiles ?? [])
  const checks = entries.filter(entry => nonTextFiles !== null && !excluded.has(entry.file) && verdicts.includes(entry.status))
  const verdictLimit = verdicts.findLast(verdict => checks.some(entry => entry.status === verdict)) ?? 'accept'
  if (files === null) return { coverage: null, checkedFiles: null, totalFiles: null, verdictLimit }
  const checked = new Set(checks.map(entry => entry.file))
  const checkedFiles = files.filter(file => checked.has(file)).length
  return { coverage: checkedFiles === files.length ? 'full' : 'partial', checkedFiles, totalFiles: files.length, verdictLimit }
}

export function allowedReviewVerdicts(entries, limit = 'accept') {
  const verdicts = Object.keys(REVIEW_VERDICTS)
  return verdicts.slice(Math.max(verdicts.indexOf(limit), verdicts.indexOf(summarizeReview(entries, null).verdictLimit)))
}

// npm's security placeholder, identified by its provenance as well as its name.
export function npmTakenDown({ npm: { version, manifest = {} } }) {
  const npms = manifest.description === 'security holding package' || manifest.github?.github?.toLowerCase() === 'npm/security-holder'
  return npms && (manifest.publisher === 'npm' || /-security(?:\.\d+)?$/u.test(version))
}

// Only findings affecting the version being reviewed constrain its verdict.
// Socket's aggregate scores also fall for other reasons; use explicit alerts.
// Alert identifiers: https://docs.socket.dev/docs/rule-conditions
export function npmReviewVerdictLimit(npm, advisoryList, socket, risk) {
  if (!npm) return 'accept'
  const index = advisoryList?.versions?.indexOf(npm.version) ?? -1
  const advisories = index < 0 ? [] : advisoryList.advisories.filter(advisory => advisory.affected.includes(index))
  const alerts = npm.private ? [] : socket?.alerts ?? []
  if (risk?.findings?.some(finding => finding.id === 'malware') || npmTakenDown({ npm }) || alerts.some(alert => alert.type === 'malware')
    || advisories.some(advisory => advisory.malware === true || npmMalwareAdvisory(advisory) || advisory.id?.startsWith('MAL-') || /^Malicious package\b/iu.test(advisory.title ?? ''))) return 'reject'
  if (advisories.some(advisory => advisory.severity === 'critical') || alerts.some(alert => alert.type === 'criticalCVE')) return 'request-changes'
  return 'accept'
}

export function needsPackageJsonReview(entries, files, nonTextFiles = []) {
  return summarizeReview(entries, files, nonTextFiles).coverage === 'partial'
    && (nonTextFiles === null || nonTextFiles.includes('package.json')
      || !entries.some(entry => entry.file === 'package.json' && Object.keys(REVIEW_VERDICTS).includes(entry.status)))
}

export function parseReviewNotes(comment) {
  return comment.replaceAll(/\r\n?/gu, '\n').split(/(?:^|\n)[\t ]*\*[\t ]+/u)
    .map((text, index) => ({ text: text.trim(), bullet: index > 0 })).filter(note => note.text)
}
