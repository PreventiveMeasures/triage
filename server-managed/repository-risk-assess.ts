// A package's risk line, as a repository risk scan tells it
// (repository-risk.ts): its version's document read and assessed, as risk
// tells one npm removed where npm has none; and how a failure is told.
import { setTimeout as delay } from 'node:timers/promises'
import { NpmRiskError, SEVERITIES, type Severity } from '../risk/index.js'
import { GithubApiError } from './github-errors.ts'
import { NpmPackageError, type NpmVersionDocument } from './npm-packages.ts'
import type { RiskLine } from './repository-risk.ts'

// An assessment refused as busy (`npm-busy`, by npm-risk.ts or the npm reads
// beneath it), or that npm asked to ask later (risk's `upstream-busy`, as its
// downloads API answers past a burst of requests), is asked again after a
// wait, up to this many times.
export const BUSY_RETRIES = 20
export const BUSY_WAIT_MS = 1000

// How long a package's risk line, or a lockfile's advisories, is told as it
// is: after it, a risk line is told stale and assessed again, as risk tells
// again what of a package changes in time, and advisories asked again, as npm
// publishes them (repository-risk.ts).
export const RISK_KEPT_MS = 60 * 60_000

// The most severe of `findings`, or null for none.
export function highestSeverity(findings: readonly { severity: Severity }[]): Severity | null {
  return SEVERITIES.find(severity => findings.some(finding => finding.severity === severity)) ?? null
}

// Why a step failed, as a line says it: an error's code, and for a lockfile
// refused, what of it its reader refused.
export type RiskFailure = { error: string; detail?: string }

// What an error is known by: a GitHub or npm failure's code, or `failed`;
// GitHub not reached with what failed (githubUnreachable), while `doing` what
// of a repository, and risk's with what it asked of npm and how that failed,
// where they say.
export function failureOf(error: unknown, doing?: string): RiskFailure {
  if (error instanceof GithubApiError && error.detail) return { error: error.message, detail: doing ? `${doing}: ${error.detail}` : error.detail }
  if (error instanceof GithubApiError || error instanceof NpmPackageError) return { error: error.message }
  if (!(error instanceof NpmRiskError)) return { error: 'failed' }
  return error.message === error.code ? { error: error.code } : { error: error.code, detail: error.message }
}

export const isBusy = (error: unknown) => (error instanceof NpmPackageError && error.status === 429) || (error instanceof NpmRiskError && error.code === 'upstream-busy')
// `work` done, asked again a while after where it is refused as busy, as
// many times as `retries`, the wait given up with `signal`.
export async function notBusy<T>(work: () => Promise<T>, signal: AbortSignal, retries = BUSY_RETRIES): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work() } catch (error) {
      if (!isBusy(error) || attempt >= retries) throw error
      await delay(BUSY_WAIT_MS * Math.min(attempt + 1, 5), undefined, { signal })
    }
  }
}

// A package to assess: npm's of its name and version, or, with an
// `integrity`, a mirror's held to it.
export interface AssessedPackage { name: string; version: string; integrity?: string }

export type Assessment = { published: string | null; findings: ({ id: string; severity: Severity } & Record<string, unknown>)[]; score: { score: number } }

// How many of what a finding found a risk line keeps, the first (its files,
// dependencies or scripts; the hosts it names anew, short as each is, up to
// TOLD_HOSTS), with how many there are (`count`), for the Packages tab's
// tooltips (repository-risk.js); and how long a text of it (npm's
// deprecation message, a script's command) may be.
export const TOLD_ROWS = 5
export const TOLD_HOSTS = 10
const TOLD_TEXT = 300

// What a risk line tells of a finding: its id and severity, whether npm took
// its package down, and of what it found (assessNpm's, risk/npm/held.js,
// combined.js), what its tooltip says, bounded (TOLD_ROWS, TOLD_TEXT): npm's
// deprecation message; its package's tier by downloads, and the known
// account or scope that lowers it; the accounts that published it and the
// one before; the scripts npm runs installing it; its files, each with what
// it runs or reaches for (their kinds), the services it names, how it is
// obfuscated, where it links, its size, or its longest line before and now;
// the dependencies it takes from elsewhere than npm or imports none of, by
// their specs; and the hosts it names anew, each where first.
export type ToldFinding = { id: string; severity: Severity; takenDown?: true } & Record<string, unknown>
type Row = Record<string, unknown>
const cut = (text: unknown) => typeof text === 'string' && text.length > TOLD_TEXT ? `${text.slice(0, TOLD_TEXT - 1)}…` : typeof text === 'string' ? text : undefined
const keysOf = (found: unknown) => found && typeof found === 'object' ? Object.keys(found) : []
const first = (key: string, rows: unknown, pick: (row: Row) => Row, most = TOLD_ROWS) => Array.isArray(rows)
  ? { [key]: (rows as Row[]).slice(0, most).map(pick), count: rows.length } : {}
const FILES: Partial<Record<string, (row: Row) => Row>> = {
  'held-runs-code': row => ({ path: row['path'], kinds: keysOf(row['found']) }),
  'held-credentials': row => ({ path: row['path'], kinds: keysOf(row['found']) }),
  'held-exfiltration': row => ({ path: row['path'], services: keysOf(row['found']) }),
  'held-remote': row => ({ path: row['path'], services: keysOf(row['found']) }),
  'held-ip-lookup': row => ({ path: row['path'], services: keysOf(row['found']) }),
  'held-obfuscated': row => ({ path: row['path'], ...row['found'] as Row }),
  'held-symlinks': row => ({ path: row['path'], link: row['link'], ...row['outside'] === true ? { outside: true } : {} }),
  'large-code': row => ({ path: row['path'], bytes: row['bytes'] }),
  'binary-code': row => ({ path: row['path'], bytes: row['bytes'] }),
  'now-unreadable': row => ({ path: row['path'], was: row['was'], now: row['now'] }),
}
export function toldFinding({ id, severity, ...found }: { id: string; severity: Severity } & Record<string, unknown>): ToldFinding {
  const told: ToldFinding = { id, severity, ...found['takenDown'] === true ? { takenDown: true as const } : {} }
  const files = FILES[id]
  if (files) return { ...told, ...first('files', found['files'], files) }
  switch (id) {
    case 'deprecated': return { ...told, message: cut(found['message']) }
    case 'popularity': return { ...told, tier: typeof found['tier'] === 'number' && Number.isFinite(found['tier']) ? found['tier'] : null,
      ...found['known'] ? { known: true } : {}, ...typeof found['scope'] === 'string' ? { scope: found['scope'] } : {}, ...typeof found['account'] === 'string' ? { account: found['account'] } : {} }
    case 'publisher': return { ...told, was: found['was'], now: found['now'], wasStanding: found['wasStanding'] ?? (found['wasKnown'] ? 'known' : 'unknown'),
      nowStanding: found['nowStanding'] ?? (found['nowKnown'] ? 'known' : 'unknown'), ...found['major'] ? { major: true } : {} }
    case 'held-install-scripts': {
      const scripts = Array.isArray(found['scripts']) ? found['scripts'] as [string, unknown][] : []
      return { ...told, scripts: scripts.slice(0, TOLD_ROWS).map(([script, command]) => [script, cut(command) ?? '']), count: scripts.length }
    }
    case 'held-non-registry-deps': return { ...told, ...first('dependencies', found['dependencies'], row => ({ name: row['name'], spec: row['now'] })) }
    case 'held-unused-deps': return { ...told, ...first('dependencies', found['dependencies'], row => ({ name: row['name'], spec: row['range'] })) }
    case 'new-hosts': return { ...told, ...first('hosts', found['hosts'], row => {
      const [place] = Array.isArray(row['places']) ? row['places'] as Row[] : []
      return { host: row['host'], ...place ? { path: place['path'], line: place['line'] } : {} }
    }, TOLD_HOSTS) }
    default: return told
  }
}

// What of a scan's source assessing a package asks (RepositoryRiskSource).
export interface AssessingSource {
  // npm's document of a version; an NpmPackageError where npm has none.
  version(name: string, version: string, signal: AbortSignal): Promise<NpmVersionDocument>
  assess(doc: NpmVersionDocument, teamScoped: boolean, signal: AbortSignal): Promise<Assessment>
  // A version npm has no document of, as risk tells one npm removed: its
  // malware alone, its package taken down by npm; an NpmRiskError where
  // nothing tells of it (npm-risk.ts npmRiskRemoved).
  removed(name: string, version: string, teamScoped: boolean, signal: AbortSignal): Promise<Assessment>
}

// A package's risk line, its version's document kept and the assessment asked
// again after a wait while the server is busy; null once the scan stops. A
// version npm has no document of is told as risk tells one npm removed
// (removedOf), its malware keeping whether its package was taken down.
export async function assessPackage(source: AssessingSource, signal: AbortSignal, pkg: AssessedPackage, teamScoped: boolean): Promise<RiskLine | null> {
  const at = { type: 'risk', ...pkg } as const
  let doc: NpmVersionDocument | NpmPackageError | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      const read = doc ??= await documentOf(source, pkg, signal)
      if (!(read instanceof NpmPackageError) && pkg.integrity !== undefined && !pkg.integrity.split(/\s+/u).includes(read.dist.integrity)) return { ...at, error: 'integrity-mismatch' }
      const { published, findings, score } = read instanceof NpmPackageError ? await removedOf(source, pkg, teamScoped, signal, read) : await assessedOf(source, pkg, teamScoped, signal, read)
      const told = findings.map(toldFinding)
      return { ...at, published, severity: highestSeverity(told), score: score.score, findings: told }
    } catch (error) {
      if (signal.aborted) return null
      if (!isBusy(error) || attempt >= BUSY_RETRIES) return { ...at, ...failureOf(error) }
      try { await delay(BUSY_WAIT_MS * Math.min(attempt + 1, 5), undefined, { signal }) } catch { return null }
    }
  }
}

// npm's document of a version, or its answer that it has none (a 404).
async function documentOf(source: AssessingSource, pkg: AssessedPackage, signal: AbortSignal): Promise<NpmVersionDocument | NpmPackageError> {
  try { return await source.version(pkg.name, pkg.version, signal) } catch (error) {
    if (error instanceof NpmPackageError && error.status === 404) return error
    throw error
  }
}

// A version's assessment; where risk finds npm no longer has it, as a document
// read from where versions' are kept doesn't tell, as one npm removed.
async function assessedOf(source: AssessingSource, pkg: AssessedPackage, teamScoped: boolean, signal: AbortSignal, doc: NpmVersionDocument): Promise<Assessment> {
  try { return await source.assess(doc, teamScoped, signal) } catch (error) {
    if (!(error instanceof NpmRiskError && error.code === 'version-not-found')) throw error
    return removedOf(source, pkg, teamScoped, signal, new NpmPackageError(404, 'package-not-found'))
  }
}

// A version npm has no document of, as risk tells one npm removed, as it
// removes every one it finds malware in (`removed`): `gone`, npm's answer of
// none, thrown where nothing tells of it.
async function removedOf(source: AssessingSource, pkg: AssessedPackage, teamScoped: boolean, signal: AbortSignal, gone: NpmPackageError): Promise<Assessment> {
  try { return await source.removed(pkg.name, pkg.version, teamScoped, signal) } catch (error) {
    throw error instanceof NpmRiskError && (error.code === 'version-not-found' || error.code === 'package-not-found') ? gone : error
  }
}
