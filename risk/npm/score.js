// A version's risk out of 100: what its findings call for, lowered by how long
// it has been out among how many who would have noticed. It orders what to read.
import { DAY_MS } from './downloads.js'

// Findings combine as independent chances, 1 − Π(1 − weight): one critical is
// 50, two are 75, one with two high 68.
const WEIGHTS = { critical: 0.5, high: 0.2, moderate: 0.08, low: 0.03, notice: 0 }
// Exposure accounts for age instead.
const TOLD_BY_AGE = new Set(['too-new'])
// Few downloads are no sign of an attack, as most packages have few, but few
// would notice one: `popularity` raises the rest by its weight, nothing alone.
const RAISES_OTHERS = new Set(['popularity'])

// An attack out for years among millions would have been found and pulled.
const MOST_LOWERED = 0.9
// Lowered from two weeks (release.js's minimum age) to two years, log scale.
const EXPOSED_FROM_DAYS = 14
const EXPOSED_DAYS = 730
// By download rank (downloads.js tier): few would notice in a small package.
// Unknown (a caller's own package, or none counted) lowers a little.
const TIER_EXPOSURE = [[200, 1], [1000, 0.95], [5000, 0.85], [20_000, 0.65], [100_000, 0.35], [Infinity, 0.1]]
const UNKNOWN_TIER_EXPOSURE = 0.25

const LEVELS = [[75, 'critical'], [50, 'high'], [25, 'moderate'], [0, 'low']]
export const npmRiskLevel = score => LEVELS.find(([from]) => score >= from)[1]

// From 0 to 1: age times reach. `published` is an ISO time, `tier` null if unknown.
export function npmExposure(published, now, tier) {
  const days = typeof published === 'string' ? (now - Date.parse(published)) / DAY_MS : NaN
  if (!(days > EXPOSED_FROM_DAYS)) return 0
  const age = Math.min(1, Math.log(days / EXPOSED_FROM_DAYS) / Math.log(EXPOSED_DAYS / EXPOSED_FROM_DAYS))
  const wide = tier === null ? UNKNOWN_TIER_EXPOSURE : TIER_EXPOSURE.find(([upTo]) => tier <= upTo)[1]
  return age * wide
}

// `{ score, level, raised, lowered? }`: 100 for malware, however old.
export function npmRiskScore(findings, { published = null, now = Date.now(), tier = null } = {}) {
  if (findings.some(({ id }) => id === 'malware')) return { score: 100, level: 'critical', raised: [{ id: 'malware', severity: 'critical' }] }
  const raised = findings.filter(({ id, severity }) => !TOLD_BY_AGE.has(id) && WEIGHTS[severity] > 0).map(({ id, severity }) => ({ id, severity }))
  const together = rows => 1 - rows.reduce((left, { severity }) => left * (1 - WEIGHTS[severity]), 1)
  const found = together(raised.filter(({ id }) => !RAISES_OTHERS.has(id)))
  const few = together(raised.filter(({ id }) => RAISES_OTHERS.has(id)))
  const called = found + few * found * (1 - found)
  const exposure = npmExposure(published, now, tier)
  const score = Math.round(100 * called * (1 - MOST_LOWERED * exposure))
  return { score, level: npmRiskLevel(score), raised: found > 0 ? raised : [],
    ...exposure > 0 ? { lowered: { days: Math.floor((now - Date.parse(published)) / DAY_MS), tier: Number.isFinite(tier) ? tier : null, by: Math.round(100 * MOST_LOWERED * exposure) / 100 } } : {} }
}
