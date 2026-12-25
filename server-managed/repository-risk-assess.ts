// A package's risk line for a repository risk scan (repository-risk.ts); a
// version npm has no document of is assessed as risk tells one npm removed.
import { setTimeout as delay } from 'node:timers/promises'
import { NpmRiskError, SEVERITIES, type Severity } from '../risk/index.js'
import { GithubApiError } from './github-errors.ts'
import { NpmPackageError, type NpmVersionDocument } from './npm-packages.ts'
import type { RiskLine } from './repository-risk-lines.ts'

// Retries for an assessment refused as busy (`npm-busy`), or that npm asked to
// ask later (risk's `upstream-busy`, as its downloads API does past a burst).
export const BUSY_RETRIES = 20
export const BUSY_WAIT_MS = 1000

// After this, a risk line is stale (a package's deprecation, age and downloads
// change in time) and advisories are asked again, as npm publishes them.
export const RISK_KEPT_MS = 60 * 60_000

export function highestSeverity(findings: readonly { severity: Severity }[]): Severity | null {
  return SEVERITIES.find(severity => findings.some(finding => finding.severity === severity)) ?? null
}

// `detail`: for a lockfile refused, what of it its reader refused.
export type RiskFailure = { error: string; detail?: string }

// A GitHub or npm failure's code, else `failed`; with GitHub's or risk's detail
// where they give one, GitHub's prefixed by what was being `doing`.
export function failureOf(error: unknown, doing?: string): RiskFailure {
  if (error instanceof GithubApiError && error.detail) return { error: error.message, detail: doing ? `${doing}: ${error.detail}` : error.detail }
  if (error instanceof GithubApiError || error instanceof NpmPackageError) return { error: error.message }
  if (!(error instanceof NpmRiskError)) return { error: 'failed' }
  return error.message === error.code ? { error: error.code } : { error: error.code, detail: error.message }
}

export const isBusy = (error: unknown) => (error instanceof NpmPackageError && error.status === 429) || (error instanceof NpmRiskError && error.code === 'upstream-busy')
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

// How many rows of a finding (files, dependencies, scripts, hosts) a risk line
// keeps beside their `count`, and how long one of its texts may be.
export const TOLD_ROWS = 5
export const TOLD_HOSTS = 10
const TOLD_TEXT = 300

// What a risk line keeps of a finding: what its Packages tab tooltip says
// (repository-risk.js), bounded by TOLD_ROWS and TOLD_TEXT.
export type ToldFinding = { id: string; severity: Severity; takenDown?: true } & Record<string, unknown>
type Row = Record<string, unknown>
const cut = (text: unknown) => typeof text === 'string' && text.length > TOLD_TEXT ? `${text.slice(0, TOLD_TEXT - 1)}…` : typeof text === 'string' ? text : undefined
const keysOf = (found: unknown) => found && typeof found === 'object' ? Object.keys(found) : []
const first = (key: string, rows: unknown, pick: (row: Row) => Row, most = TOLD_ROWS) => Array.isArray(rows)
  ? { [key]: (rows as Row[]).slice(0, most).map(pick), count: rows.length } : {}
const FILES: Partial<Record<string, (row: Row) => Row>> = {
  ...Object.fromEntries(['runs-code', 'credentials', 'whole-env', 'publish', 'shell', 'persistence']
    .map(id => [`held-${id}`, (row: Row): Row => ({ path: row['path'], kinds: keysOf(row['found']) })])),
  'held-exfiltration': row => ({ path: row['path'], services: keysOf(row['found']) }),
  'held-remote': row => ({ path: row['path'], services: keysOf(row['found']) }),
  'held-ip-lookup': row => ({ path: row['path'], services: keysOf(row['found']) }),
  'held-obfuscated': row => ({ path: row['path'], ...row['found'] as Row }),
  'held-invisible': row => ({ path: row['path'], characters: row['found'] }),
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
      ...found['uncounted'] === true ? { uncounted: true } : {}, ...found['known'] ? { known: true } : {}, ...typeof found['scope'] === 'string' ? { scope: found['scope'] } : {}, ...typeof found['account'] === 'string' ? { account: found['account'] } : {} }
    case 'trusted-publisher-lost': return { ...told, was: found['was'], now: found['now'] }
    case 'publisher': return { ...told, was: found['was'], now: found['now'], wasStanding: found['wasStanding'] ?? (found['wasKnown'] ? 'known' : 'unknown'),
      nowStanding: found['nowStanding'] ?? (found['nowKnown'] ? 'known' : 'unknown'), ...found['major'] ? { major: true } : {} }
    case 'held-install-scripts': {
      const scripts = Array.isArray(found['scripts']) ? found['scripts'] as [string, unknown][] : []
      // Those of the packages it bundles, then the commands new to its gyp
      // files, after its own, in what rows are left.
      const rows = (key: string) => Array.isArray(found[key]) ? found[key] as Row[] : []
      const bundled = rows('bundled'), gyp = rows('gyp')
      const kept = bundled.slice(0, Math.max(0, TOLD_ROWS - scripts.length)).map(row => ({ path: row['path'], script: row['script'], command: cut(row['command']) ?? '' }))
      const built = gyp.slice(0, Math.max(0, TOLD_ROWS - scripts.length - kept.length)).map(row => ({ path: row['path'], command: cut(row['command']) ?? '' }))
      return { ...told, scripts: scripts.slice(0, TOLD_ROWS).map(([script, command]) => [script, cut(command) ?? '']), ...kept.length > 0 ? { bundled: kept } : {},
        ...built.length > 0 ? { gyp: built } : {}, ...found['major'] ? { major: true } : {}, count: scripts.length + bundled.length + gyp.length }
    }
    case 'held-unlisted-scripts': {
      const pairs = (rows: unknown) => (Array.isArray(rows) ? rows as [string, unknown][] : []).slice(0, TOLD_ROWS).map(([script, command]) => [script, cut(command) ?? ''])
      return { ...told, scripts: pairs(found['scripts']), listed: pairs(found['listed']), count: Array.isArray(found['scripts']) ? found['scripts'].length : 0 }
    }
    case 'held-non-registry-deps': return { ...told, ...first('dependencies', found['dependencies'], row => ({ name: row['name'], spec: row['now'] })) }
    case 'held-unused-deps': return { ...told, ...first('dependencies', found['dependencies'], row => ({ name: row['name'], spec: row['range'] })) }
    case 'new-deps': return { ...told, ...first('dependencies', found['dependencies'], row => ({ name: row['name'], spec: row['range'], ...typeof row['created'] === 'string' ? { created: true } : {} })) }
    case 'new-hosts': return { ...told, ...first('hosts', found['hosts'], row => {
      const [place] = Array.isArray(row['places']) ? row['places'] as Row[] : []
      return { host: row['host'], ...place ? { path: place['path'], line: place['line'] } : {} }
    }, TOLD_HOSTS) }
    default: return told
  }
}

export interface AssessingSource {
  // npm's document of a version; an NpmPackageError where npm has none.
  version(name: string, version: string, signal: AbortSignal): Promise<NpmVersionDocument>
  assess(doc: NpmVersionDocument, teamScoped: boolean, signal: AbortSignal): Promise<Assessment>
  // A version npm has no document of, as risk tells one npm removed: its
  // malware alone, its package taken down by npm; an NpmRiskError where
  // nothing tells of it (npm-risk.ts npmRiskRemoved).
  removed(name: string, version: string, teamScoped: boolean, signal: AbortSignal): Promise<Assessment>
  // A package as it would be assessed again, of what is kept alone, npm saying it is
  // unchanged: null where it has to be assessed anew. Throws where npm doesn't answer
  // (npm-risk.ts npmRiskAsKept).
  asKept?(pkg: AssessedPackage, teamScoped: boolean, signal: AbortSignal): Promise<Assessment | null>
}

// A package's line as assessed.
export function riskLine(pkg: AssessedPackage, { published, findings, score }: Assessment): RiskLine {
  const told = findings.map(toldFinding)
  return { type: 'risk', ...pkg, published, severity: highestSeverity(told), score: score.score, findings: told }
}

// Retried while busy, the version's document read once; null once the scan stops.
export async function assessPackage(source: AssessingSource, signal: AbortSignal, pkg: AssessedPackage, teamScoped: boolean): Promise<RiskLine | null> {
  const at = { type: 'risk', ...pkg } as const
  let doc: NpmVersionDocument | NpmPackageError | undefined
  try {
    return await notBusy(async (): Promise<RiskLine> => {
      const read = doc ??= await documentOf(source, pkg, signal)
      if (!(read instanceof NpmPackageError) && pkg.integrity !== undefined && !pkg.integrity.split(/\s+/u).includes(read.dist.integrity)) return { ...at, error: 'integrity-mismatch' }
      return riskLine(pkg, read instanceof NpmPackageError ? await removedOf(source, pkg, teamScoped, signal, read) : await assessedOf(source, pkg, teamScoped, signal, read))
    }, signal)
  } catch (error) { return signal.aborted ? null : { ...at, ...failureOf(error) } }
}

async function documentOf(source: AssessingSource, pkg: AssessedPackage, signal: AbortSignal): Promise<NpmVersionDocument | NpmPackageError> {
  try { return await source.version(pkg.name, pkg.version, signal) } catch (error) {
    if (error instanceof NpmPackageError && error.status === 404) return error
    throw error
  }
}

// A kept document doesn't tell that npm no longer has the version; risk does.
async function assessedOf(source: AssessingSource, pkg: AssessedPackage, teamScoped: boolean, signal: AbortSignal, doc: NpmVersionDocument): Promise<Assessment> {
  try { return await source.assess(doc, teamScoped, signal) } catch (error) {
    if (!(error instanceof NpmRiskError && error.code === 'version-not-found')) throw error
    return removedOf(source, pkg, teamScoped, signal, new NpmPackageError(404, 'package-not-found'))
  }
}

// npm removes every version it finds malware in; `gone` is thrown where
// nothing tells of the version.
async function removedOf(source: AssessingSource, pkg: AssessedPackage, teamScoped: boolean, signal: AbortSignal, gone: NpmPackageError): Promise<Assessment> {
  try { return await source.removed(pkg.name, pkg.version, teamScoped, signal) } catch (error) {
    throw error instanceof NpmRiskError && (error.code === 'version-not-found' || error.code === 'package-not-found') ? gone : error
  }
}
