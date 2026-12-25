// Fixture server for the managed UI: no auth, persistence or OAuth, just fixture
// data and in-memory triage. Run `node server-managed/test-server.ts` beside
// `BACKEND_PORT=8766 PROXY_PORT=8016 node build.js serve`.
/* eslint-disable max-lines */
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import { DEFAULT_MANAGED_SCAN_MODEL, MANAGED_SCAN_MODELS } from '../common/managed/scan-models.ts'
import { MAX_TRIAGE_BODY_BYTES, MAX_TRIAGE_ENTRIES, type TriageEntryPatch, parseTriageEntryPatch } from '../common/managed/triage.ts'
import { acceptsReportMetadata } from './report-response.ts'
import { liteWorkspace } from '../common/managed/finding-detail.js'
import { managedReportConfirmedDefaultOffered, managedTeamView } from '../common/managed/team-app.js'
import { packTeamReports } from '../common/managed/finding-values.js'
import { findingsRepository, readManagedReport } from '../common/managed/report-content.ts'
import { type ManagedComment, canDeleteComment, parseCommentBody } from '../common/managed/comments.ts'
import { createHash, randomUUID } from 'node:crypto'
import { backfillFindingIds, reportEntries } from '@preventive/report'
import { teamCatalogRevision } from './team-catalog.ts'
import { BundleBuildError, githubBundleFilename, parseBundleBuild } from './bundle-build.ts'
import { PULSE_WEEKS, pulseSince } from './repository-pulse.ts'
import { NpmPackageError, readNpmVersion, readNpmVersions } from './npm-packages.ts'
import { loadNpmPackageBody, loadNpmTarball } from './npm-loads.ts'
import { parseTeamNpmScopes } from './team-npm-scopes.ts'
import { npmPackageScope } from '../common/managed/npm-packages.js'
import { type Maker, coauthorFacts, coauthorsOf } from './commit-coauthors.ts'
import { APP_AGENTS } from './app-agents.ts'
import { usesOfKey } from '../risk/index.js'
import { actionsLines } from './repository-actions.ts'
import { SHA } from './github-values.ts'
import { nextScheduleRun, parseScheduleInput } from '../common/managed/scan-schedule.ts'

const host = process.env['MANAGED_TEST_HOST'] ?? '127.0.0.1'
const port = Number(process.env['MANAGED_TEST_PORT'] ?? 8766)
// `view` previews the team landing, `manage` the content role.
const role = process.env['MANAGED_TEST_ROLE'] ?? 'admin'
// An admin or a manager: one who manages content, hidden reports and bundles too.
const manages = role === 'admin' || role === 'manage'

// The real service will return the model ids and the effort levels it allows
// for each model. Printable names are intentionally omitted: the client owns
// the small, stable catalogue used to turn known ids into friendly labels.
const scanModels = MANAGED_SCAN_MODELS

const repositories = [
  {
    id: 101, fullName: 'example/managed-fixtures', private: true, visibility: 'private',
    installed: true, selected: true, htmlUrl: 'https://github.com/example/managed-fixtures',
  },
  {
    id: 102, fullName: 'example/worker-service', private: true, visibility: 'private',
    installed: true, selected: true, htmlUrl: 'https://github.com/example/worker-service',
  },
  {
    id: 103, fullName: 'example/public-playground', private: false, visibility: 'public',
    installed: false, selected: false, htmlUrl: 'https://github.com/example/public-playground',
  },
  {
    id: 104, fullName: 'example/managed-public', private: false, visibility: 'public',
    installed: true, selected: false, htmlUrl: 'https://github.com/example/managed-public',
  },
  {
    id: 105, fullName: 'acme/api-service', private: false, visibility: 'internal',
    installed: true, selected: true, htmlUrl: 'https://github.com/acme/api-service',
  },
  {
    id: 106, fullName: 'tools/public-library', private: false, visibility: 'public',
    installed: false, selected: true, htmlUrl: 'https://github.com/tools/public-library',
    // Archived on GitHub since it was connected: a risk scan leaves it out.
    archived: true,
  },
]

const users = [
  { id: 'fixture-user', login: 'managed-preview', name: 'Managed preview', role, lastSeenAt: 1_758_000_000_000, lastActivityAt: 1_757_999_000_000 },
  { id: 'fixture-alex', login: 'alex-security', name: 'Alex Security', role: 'manage', lastSeenAt: 1_757_997_000_000, lastActivityAt: 1_757_996_000_000 },
  { id: 'fixture-riley', login: 'riley-reviewer', name: 'Riley Reviewer', role: 'triage', lastSeenAt: 1_757_991_000_000, lastActivityAt: 1_757_988_000_000 },
  { id: 'fixture-sam', login: 'sam-observer', name: 'Sam Observer', role: 'view', lastSeenAt: 1_757_950_000_000, lastActivityAt: 1_757_900_000_000 },
]

const history = [
  { id: 'history-1', kind: 'triage', actor: 'riley-reviewer', action: 'marked a finding In progress', reportId: 'fixture-report-1', report: 'managed-fixture.json', repo: 'example/managed-fixtures', finding: 'managed-fixture-1', at: 1_758_000_000_000 },
  { id: 'history-review', kind: 'review', actor: 'riley-reviewer', action: 'published a review (Accept with nits)', reportId: '', report: '@example/http-client@2.4.0 compared with 2.3.1', repo: '', finding: '', at: 1_757_999_500_000 },
  { id: 'history-2', kind: 'visibility', actor: 'alex-security', action: 'made a report visible', reportId: 'fixture-report-3', report: 'managed-api.json', repo: 'example/managed-fixtures', finding: '', at: 1_757_999_000_000 },
  { id: 'history-3', bundleId: 'fixture-bundle-1', kind: 'upload', actor: 'alex-security', action: 'built a bundle', reportId: '', report: 'managed-fixtures.stasis', repo: 'example/managed-fixtures', finding: '', at: 1_757_998_000_000 },
  { id: 'history-4', kind: 'triage', actor: 'sam-observer', action: 'added a comment', reportId: 'fixture-report-2', report: 'managed-worker.json', repo: 'example/worker-service', finding: 'managed-fixture-2', at: 1_757_910_000_000 },
]

const reportFixtures = [
  {
    id: 'fixture-report-1', slug: 'fixture-report-1', filename: 'managed-fixture.json', repoId: 101,
    repoDirectory: '', repoEmbedded: true, analyzer: null, visible: false,
    uploadedByLogin: 'alex-security', byteSize: 318, bundleFilename: 'managed-fixtures.stasis',
    bundleIntegrity: 'sha512-fixture-managed-1',
    content: JSON.stringify({
      source: 'deepview',
      repo: { github: 'https://github.com/example/managed-fixtures' },
      tree: {
        'src/example.js': { size: 120, imports: ['src/worker.js'] },
        'src/worker.js': { size: 80, imports: [] },
      },
      findings: [{
        id: 'managed-fixture-1', severity: 'medium', confidence: 8,
        title: 'Fixture finding', file: 'src/example.js', line: 12,
        description: 'A dummy managed report for local UI preview.',
      }],
    }),
  },
  {
    id: 'fixture-report-2', slug: 'fixture-report-2', filename: 'managed-worker.json', repoId: 102,
    repoDirectory: 'services/worker', repoEmbedded: true, analyzer: 'codex-security', visible: false,
    uploadedByLogin: 'riley-reviewer', byteSize: 342, bundleFilename: null,
    bundleIntegrity: 'sha512-fixture-managed-2',
    content: JSON.stringify({
      source: 'deepview',
      repo: { github: 'https://github.com/example/worker-service' },
      findings: [{
        id: 'managed-fixture-2', severity: 'low', confidence: 6,
        title: 'Second fixture finding', file: 'src/worker.js', line: 4,
        description: 'Another canned report returned by the preview server.',
      }],
    }),
  },
  {
    id: 'fixture-report-3', slug: 'fixture-report-3', filename: 'managed-api.json', repoId: 101,
    repoDirectory: 'packages/api', repoEmbedded: true, analyzer: 'claude-security', visible: true,
    uploadedByLogin: 'sam-observer', byteSize: 356, bundleFilename: 'managed-fixtures.stasis',
    bundleIntegrity: 'sha512-fixture-managed-1',
    content: JSON.stringify({
      source: 'claude-security',
      repo: { github: 'https://github.com/example/managed-fixtures' },
      findings: [{
        id: 'managed-fixture-3', severity: 'high', confidence: 9, isApp: true, revalidate: 'revalidation',
        title: 'API fixture finding', file: 'src/api.js', line: 27,
        description: 'A third canned report keeps the managed list realistic.',
      }],
    }),
  },
  {
    id: 'fixture-report-md', slug: 'fixture-report-md', filename: 'report.md', repoId: 101,
    repoDirectory: '', repoEmbedded: true, analyzer: 'claude-security', visible: true,
    uploadedByLogin: 'sam-observer', byteSize: 340, bundleFilename: 'managed-fixtures.stasis',
    bundleIntegrity: 'sha512-fixture-managed-1',
    content: [
      '# Markdown security finding',
      '', '## Details', 'A Claude Security Markdown report for sidebar navigation.',
      '', '## Location', '[src/example.js](https://github.com/example/managed-fixtures/blob/main/src/example.js#L12)',
      '', '---', '**Severity:** high', '**Repository:** example/managed-fixtures',
    ].join('\n'),
  },
  {
    id: 'fixture-report-4', slug: 'fixture-report-4', filename: 'detached-preview.json', repoId: null,
    repoDirectory: '', repoEmbedded: false, analyzer: 'deepsec', visible: false,
    uploadedByLogin: 'alex-security', byteSize: 284, bundleFilename: null,
    bundleIntegrity: null,
    content: JSON.stringify({
      source: 'deepview',
      findings: [{
        id: 'managed-fixture-4', severity: 'medium', confidence: 7,
        title: 'Unattached preview finding', file: 'src/preview.js', line: 8,
        description: 'An unattached report used to preview assigning a repository later.',
        repo: { github: 'example/worker-service' },
      }],
    }),
  },
]

// A dependencies report on serveRiskFixture's first repository: a finding reaching
// path-to-regexp's advisory, verdicts on minimist's and event-stream's.
const PATH_TO_REGEXP = { ecosystem: 'npm', name: 'path-to-regexp', source: 'osv', id: 'GHSA-37ch-88jc-xwx2', ghsa: 'GHSA-37ch-88jc-xwx2',
  url: 'https://github.com/advisories/GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'] }
reportFixtures.push({
  id: 'fixture-report-deps', slug: 'fixture-report-deps', filename: 'deepview-dependencies.json', repoId: 101,
  repoDirectory: '', repoEmbedded: true, analyzer: 'deepview', visible: true,
  uploadedByLogin: 'alex-security', byteSize: 1890, bundleFilename: 'managed-fixtures.stasis',
  bundleIntegrity: 'sha512-fixture-managed-1',
  content: JSON.stringify({
    source: 'deepview', type: 'dependencies',
    repo: { github: 'example/managed-fixtures', directory: '' }, bundleHashes: ['sha512-fixture-managed-1'],
    dependencies: [
      { advisory: PATH_TO_REGEXP, finding: 'managed-fixture-deps-1', reachable: true, triggerable: true, significant: true,
        verdict: 'The router compiles each caller-supplied route.' },
      { advisory: { ecosystem: 'npm', name: 'minimist', source: 'osv', id: 'GHSA-xvch-5gv4-984h' }, reachable: true, triggerable: true, significant: false,
        severity: 'none', title: 'Prototype pollution with nothing to pollute', description: 'Only the build step parses arguments, and only its own.',
        verdict: 'The bundle never reads process.argv.' },
      { advisory: { ecosystem: 'npm', name: 'event-stream', source: 'osv', id: 'GHSA-mh6f-8j2x-4483' }, reachable: false, triggerable: false, significant: false,
        verdict: 'Nothing the app runs imports it.' },
    ],
    findings: [{
      id: 'managed-fixture-deps-1', severity: 'high', confidence: 8, file: 'node_modules/path-to-regexp/index.js', line: 33,
      package: { npm: { name: 'path-to-regexp', version: '0.1.12' } }, advisory: PATH_TO_REGEXP,
      title: 'Caller-supplied routes compile into a backtracking expression',
      description: 'The router hands each request\'s route to pathToRegexp, whose output backtracks on many parameters.',
      impact: 'A crafted path stalls the event loop.', recommendation: 'Upgrade path-to-regexp to 0.1.13.',
    }],
  }),
})

reportFixtures.push({ ...reportFixtures[0]!, id: 'fixture-links', slug: 'fixture-links', filename: 'managed-links.json',
  repoId: 101, analyzer: 'links', repoEmbedded: false, visible: true, bundleFilename: null, bundleIntegrity: '',
  content: JSON.stringify([[{ id: 'managed-fixture-1' }, { id: 'managed-fixture-3' }]]),
})

const reportMetadata = reportFixtures.map(({ content, ...metadata }) => ({
  ...metadata,
  repoFullName: repoById(metadata.repoId)?.fullName ?? null,
  uploadedAt: 1_758_000_000_000,
  // Whether the reports page offers to open it on Confirmed, as the managed
  // server reads it (report-opening.ts), and whether it does.
  confirmedOffered: metadata.analyzer !== 'links' && managedReportConfirmedDefaultOffered(metadata.filename, readManagedReport(content, metadata.filename).data),
  confirmedDefault: false,
}))

// The IDs of a fixture report's findings, read as the managed server reads it.
const findingIds = (report: { content: string; filename: string }) => {
  const { findings } = readManagedReport(report.content, report.filename).data
  return Array.isArray(findings) ? (findings as { id: string }[]).map(finding => finding.id) : []
}
// A fixture report's repository, as the managed server answers it beside the report.
const reportRepo = (report: { repoId: number | null; repoDirectory: string }) =>
  ({ github: repoById(report.repoId)?.fullName ?? null, directory: report.repoDirectory })

const bundles = [
  {
    id: 'fixture-bundle-1', slug: 'fixture-bundle-1', filename: 'managed-fixtures.stasis', kind: 'stasis',
    repoDirectory: '', integrity: 'sha512-fixture-managed-1', byteSize: 4_827_136, repoId: 101,
    visible: true, uploadedByLogin: 'alex-security', uploadedAt: 1_757_900_000_000, provenance: 'build',
  },
  {
    id: 'fixture-bundle-2', slug: 'fixture-bundle-2', filename: 'worker-sourcemaps.zip', kind: 'sourcemaps',
    repoDirectory: 'services/worker', integrity: 'sha512-fixture-managed-2', byteSize: 1_204_288, repoId: 102,
    visible: false, uploadedByLogin: 'riley-reviewer', uploadedAt: 1_757_700_000_000, provenance: 'upload',
  },
  {
    id: 'fixture-bundle-3', slug: 'fixture-bundle-3', filename: 'detached-preview.stasis', kind: 'stasis',
    repoDirectory: '', integrity: 'sha512-fixture-managed-3', byteSize: 786_432, repoId: null,
    visible: false, uploadedByLogin: 'sam-observer', uploadedAt: 1_757_500_000_000, provenance: 'upload',
  },
  {
    id: 'fixture-bundle-4', slug: 'fixture-bundle-4', filename: 'managed-fixtures-sourcemaps.zip', kind: 'sourcemaps',
    repoDirectory: 'packages/api', integrity: 'sha512-fixture-managed-4', byteSize: 512_000, repoId: 101,
    visible: true, uploadedByLogin: 'alex-security', uploadedAt: 1_757_300_000_000, provenance: null,
  },
]

// The first fixture bundle's dependency review (GET /api/bundles/:id/dependency-review,
// bundle-dependency-reviews.ts): some of its npm versions wanting reviews, one
// from git, one its lockfiles lock nowhere, failing it.
const BUNDLE_DEPENDENCY_REVIEW = {
  head: 'f'.repeat(40), cut: false, versions: 42, unlocked: [{ name: 'left-behind', version: '0.3.1' }], moreUnlocked: 0,
  review: { required: 2, since: 'd'.repeat(40), canReview: true, toReview: 0, unreviewed: 3, unsupported: 1 },
  lockfiles: [{ paths: ['package-lock.json'], added: [], more: 0, moreLocked: 0, moreUnreviewed: 0, moreUnsupported: 0,
    unreviewed: [{ name: 'lodash', version: '4.17.21', source: 'registry', reviews: 1, reviewers: [{ login: 'alex-security', status: 'accept', passes: true }] },
      { name: 'ms', version: '2.1.3', source: 'registry', reviews: 0 }, { name: 'debug', version: '4.3.7', source: 'registry', reviews: 0 }],
    unsupported: [{ name: 'internal-tools', version: '1.0.0', source: 'git', from: 'git+ssh://github.com/example/internal-tools.git', unsupported: 'git' }] }],
}

// The first fixture bundle's validation (GET and POST /api/bundles/:id/validation,
// bundle-validation.ts): none till it is validated, then two files differing,
// one unexpected, a patched package and one not checked.
let fixtureValidatedAt: number | null = null
const bundleValidationFixture = () => ({
  validatedAt: fixtureValidatedAt, status: 'invalid', own: { checked: true, repository: 'example/managed-fixtures', commit: 'f'.repeat(40), ref: { branch: 'main' }, directory: '' },
  lockfiles: ['pnpm-lock.yaml'],
  counts: { files: 127, own: 40, dependencies: 87, matched: 122, eol: 0, differs: 2, unexpected: 1, unverified: 2, skipped: 0, packages: 24, validPackages: 22, lockFailures: 0,
    misplaced: 0 },
  problems: [{ path: 'node_modules/left-pad/index.js', kind: 'differs', of: 'npm:left-pad@1.3.0' }, { path: 'src/generated.js', kind: 'unexpected', of: 'own' },
    { path: 'src/link.js', kind: 'differs', of: 'own', reason: 'symlink' }], moreProblems: 0,
  packages: [{ ecosystem: 'composer', name: 'example/php', version: '1.0.0', files: 2, status: 'unverified', reason: 'unsupported' },
    { ecosystem: 'npm', name: 'left-pad', version: '1.3.0', files: 1, status: 'invalid' },
    { ecosystem: 'npm', name: 'ms', version: '2.1.3', files: 2, status: 'valid', patch: { hash: 'ab'.repeat(32), path: 'patches/ms@2.1.3.patch', from: 'bundle', verified: true,
      applied: true } }],
})
function serveBundleValidation(path: string, method: string, res: ServerResponse): boolean {
  const id = /^\/api\/bundles\/([^/]+)\/validation$/u.exec(path)?.[1]
  if (id === undefined) return false
  if (method === 'POST' && id === 'fixture-bundle-1') fixtureValidatedAt = Date.now()
  sendJson(res, 200, { validation: id === 'fixture-bundle-1' && fixtureValidatedAt !== null ? bundleValidationFixture() : null })
  return true
}

function serveBundleDependencyReview(path: string, res: ServerResponse): boolean {
  const id = /^\/api\/bundles\/([^/]+)\/dependency-review$/u.exec(path)?.[1]
  if (id === undefined) return false
  sendJson(res, 200, id === 'fixture-bundle-1' ? BUNDLE_DEPENDENCY_REVIEW : { review: null })
  return true
}

const teamFixtures = [
  {
    id: 'fixture-team', slug: 'fixture-team', name: 'Security fixtures',
    reportIds: ['fixture-report-1', 'fixture-report-2', 'fixture-report-3', 'fixture-report-md', 'fixture-links'],
    repoLinks: [{ repoId: 101, path: '' }, { repoId: 102, path: 'services/worker' }],
    memberIds: ['fixture-user', 'fixture-alex', 'fixture-riley'],
  },
  {
    id: 'fixture-team-platform', slug: 'fixture-team-platform', name: 'Platform review',
    reportIds: ['fixture-report-2'],
    repoLinks: [{ repoId: 102, path: '' }],
    memberIds: ['fixture-user', 'fixture-sam'],
  },
]

// The GitHub accounts owning the fixture repositories, as GitHub tells them,
// and the icon each team shows (an organization's), in memory.
const fixtureOwners = new Map([
  ['example', { id: 70001, login: 'example', type: 'Organization' }],
  ['acme', { id: 70002, login: 'acme', type: 'Organization' }],
  ['tools', { id: 70003, login: 'tools', type: 'User' }],
])
const teamIcons = new Map<string, { id: number; login: string }>()
const teamIconOf = (teamId: string) => {
  const icon = teamIcons.get(teamId)
  return icon ? { icon } : {}
}

// A team's icon choices: the organizations owning its repositories, as the
// managed server tells them (http.ts handleTeamIcons).
function teamIconChoices(team: (typeof teamFixtures)[number]) {
  const owners = new Set(team.repoLinks.map(link => repoById(link.repoId)?.fullName.split('/')[0]?.toLowerCase() ?? ''))
  const organizations = [...owners].flatMap(owner => {
    const account = fixtureOwners.get(owner)
    return account?.type === 'Organization' ? [{ id: account.id, login: account.login }] : []
  })
  return { organizations, unchecked: [] }
}

// The icon picker's reads and choices (admin only, as handleAdmin checks).
async function serveTeamIconFixture(req: IncomingMessage, url: URL, method: string, res: ServerResponse): Promise<boolean> {
  if (url.pathname === '/api/admin/teams/icons') {
    if (method !== 'GET') { send405(res); return true }
    const team = teamFixtures.find(candidate => candidate.id === url.searchParams.get('teamId'))
    sendJson(res, team ? 200 : 404, team ? teamIconChoices(team) : { error: 'no-team' })
    return true
  }
  if (url.pathname !== '/api/admin/teams/set-icon') return false
  if (method !== 'POST') { send405(res); return true }
  const body = await readJson(req) as { teamId?: string; organization?: string | null }
  const team = teamFixtures.find(candidate => candidate.id === body.teamId)
  if (!team) { sendJson(res, 404, { error: 'no-team' }); return true }
  const icon = body.organization == null ? null
    : teamIconChoices(team).organizations.find(organization => organization.login.toLowerCase() === body.organization!.toLowerCase())
  if (icon === undefined) { sendJson(res, 400, { error: 'not-team-organization' }); return true }
  if (icon) teamIcons.set(team.id, icon)
  else teamIcons.delete(team.id)
  for (const client of fixtureFeeds) client.write(teamsEvent())
  sendJson(res, 200, { ok: true, icon })
  return true
}

// An organization's avatar, a team's icon (`/api/avatar/org-<id>`): its
// initial on a square, no CDN needed.
function organizationAvatarFixture(url: URL, method: string, res: ServerResponse): boolean {
  const id = method === 'GET' ? /^\/api\/avatar\/org-(\d{1,12})$/u.exec(url.pathname)?.[1] : undefined
  if (id === undefined) return false
  const account = [...fixtureOwners.values()].find(owner => owner.id === Number(id) && owner.type === 'Organization')
  if (!account) { sendJson(res, 404, { error: 'no-avatar' }); return true }
  const color = ['#7a5cc2', '#2f8f83'][account.id % 2]
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${color}"/><text x="16" y="21.5" text-anchor="middle" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="15" font-weight="700" fill="white">${account.login[0]!.toUpperCase()}</text></svg>`
  res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' })
  res.end(svg)
  return true
}

// Whether a team's repository link reaches `item`: of its repository, within
// its path, or of no directory there.
function linkReaches(link: { repoId: number; path: string }, item: { repoId: number | null; repoDirectory?: string }): boolean {
  return link.repoId === item.repoId
    && (item.repoDirectory == null || !link.path || item.repoDirectory === link.path || item.repoDirectory.startsWith(link.path + '/'))
}

function canManageFixture(content: { repoId: number | null; repoDirectory?: string }): boolean {
  return teamFixtures.some(team => team.memberIds.includes('fixture-user') && team.repoLinks.some(link => linkReaches(link, content)))
}

function repoById(id: number | null) { return id == null ? undefined : repositories.find((repo) => repo.id === id) }

function reportById(id: string) { return reportFixtures.find(report => report.id === id) }

// The connected repositories, as the admin pages offer them.
const connectedRepos = () => repositories.filter(repo => repo.selected).map(repo => ({ repoId: repo.id, fullName: repo.fullName }))
// A team's linked repository, named as the catalogs name it.
const linkedRepo = (link: { repoId: number }) => ({ repoId: link.repoId, fullName: repoById(link.repoId)?.fullName ?? `repository-${link.repoId}` })

function userById(id: string) {
  return users.find((user) => user.id === id)
}

// The fixture user's profile: a linked GitHub account to take the name or
// avatar from, unlinked in memory. Linking needs GitHub, so it is not faked.
const linkedAccounts = [{ id: 'fixture-linked', login: 'managed-preview-work', name: 'Preview at Work', linkedAt: 1_757_000_000_000 }]
const profileChoice: { name: string | null; avatar: string | null } = { name: null, avatar: null }
function fixtureProfile() {
  const linked = linkedAccounts.find(account => account.id === profileChoice.name)
  return { login: 'managed-preview', name: linked ? linked.name : 'Managed preview', githubName: 'Managed preview',
    nameAccount: profileChoice.name, avatarAccount: profileChoice.avatar, accounts: linkedAccounts }
}

// The fixture user's avatar is the one chosen on their profile, as the server's.
function fixtureAvatar(requested: string, own: boolean) {
  const id = requested === 'fixture-user' && !own ? profileChoice.avatar ?? requested : requested
  return { id, user: userById(id) ?? linkedAccounts.find(account => account.id === id) }
}

async function handleProfile(req: IncomingMessage, res: ServerResponse, method: string, path: string): Promise<void> {
  const route = /^\/api\/auth\/profile(?:\/accounts\/([^/]+))?$/u.exec(path)
  if (!route) { sendJson(res, 404, { error: 'not-found' }); return }
  const unlink = route[1] == null ? null : decodeURIComponent(route[1])
  if (unlink != null) {
    if (method !== 'DELETE') { send405(res); return }
    const index = linkedAccounts.findIndex(account => account.id === unlink)
    if (index < 0) { sendJson(res, 404, { error: 'no-account' }); return }
    linkedAccounts.splice(index, 1)
    for (const key of ['name', 'avatar'] as const) if (profileChoice[key] === unlink) profileChoice[key] = null
  } else if (method === 'POST') {
    const body = await readJson(req) as Partial<typeof profileChoice>
    for (const key of ['name', 'avatar'] as const) {
      const value = body[key]
      if (value === undefined) continue
      if (value !== null && !linkedAccounts.some(account => account.id === value)) { sendJson(res, 404, { error: 'no-account' }); return }
      profileChoice[key] = value
    }
  } else if (method !== 'GET') { send405(res); return }
  sendJson(res, 200, { profile: fixtureProfile() })
}

function teamReportRefs(team: (typeof teamFixtures)[number]) {
  return team.reportIds
    .flatMap(id => reportMetadata.filter(report => report.id === id && (report.visible || manages)))
    .map((report) => ({ id: report.id, slug: report.slug, filename: report.filename, visible: report.visible, analyzer: report.analyzer, repoFullName: report.repoFullName, repoDirectory: report.repoDirectory,
      ...report.confirmedDefault ? { cacheKey: 'confirmed' } : {} }))
}

const currentTeams = () => teamFixtures.map((team) => ({
  id: team.id,
  slug: team.slug,
  name: team.name,
  ...teamIconOf(team.id),
  permissions: { dependencies: true, security: true },
  repos: team.repoLinks.map(link => ({ ...linkedRepo(link), path: link.path || null })),
  reports: teamReportRefs(team),
  bundles: bundles.filter(bundle => bundle.visible || manages).filter(bundle => team.repoLinks.some(link => linkReaches(link, bundle))).map((bundle) => ({ id: bundle.id, slug: bundle.slug, kind: bundle.kind, visible: bundle.visible, integrity: bundle.integrity, byteSize: bundle.byteSize, repoId: bundle.repoId!, repoDirectory: bundle.repoDirectory, filename: bundle.filename, repoFullName: repoById(bundle.repoId)?.fullName ?? '' })),
}))

function adminTeams() {
  return teamFixtures.map((team) => ({
    id: team.id,
    slug: team.slug,
    name: team.name,
    ...teamIconOf(team.id),
    repos: team.repoLinks.map((link) => ({ ...linkedRepo(link), path: link.path })),
    members: team.memberIds.map((id) => {
      const user = userById(id)
      return {
        userId: id,
        login: user?.login ?? id,
        dependencies: id === 'fixture-user' || id === 'fixture-alex',
        security: id !== 'fixture-sam',
      }
    }),
  }))
}

function handleAdminCatalog(url: URL, method: string, res: ServerResponse): boolean {
  if (url.pathname === '/api/admin/scan-results') {
    if (method !== 'GET') { send405(res); return true }
    // Scan-server results exist independently of saved/exported reports. These
    // IDs deliberately do not reference reportMetadata or its visibility flags.
    sendJson(res, 200, {
      bundles: bundles.filter(bundle => ['fixture-bundle-1', 'fixture-bundle-2'].includes(bundle.id)),
      results: [
        { id: 'result-security-1', bundleId: 'fixture-bundle-1', title: 'Security scan', model: 'anthropic/claude-opus-5', analyzer: 'claude-security', findings: 12, createdAt: 'Today, 09:42' },
        { id: 'result-generic-1', bundleId: 'fixture-bundle-1', title: 'Generic scan', model: 'openai/gpt-6-astra', analyzer: 'codex-security', findings: 28, createdAt: 'Today, 10:15' },
        { id: 'result-correctness-1', bundleId: 'fixture-bundle-1', title: 'Correctness scan', model: 'moonshotai/kimi-k3', findings: 7, createdAt: 'Today, 10:38' },
        { id: 'result-security-2', bundleId: 'fixture-bundle-2', title: 'Security scan', model: 'anthropic/claude-opus-5', analyzer: 'claude-security', findings: 4, createdAt: 'Yesterday, 17:20' },
        { id: 'result-generic-2', bundleId: 'fixture-bundle-2', title: 'Generic scan', model: 'openai/gpt-6-astra', analyzer: 'codex-security', findings: 9, createdAt: 'Yesterday, 17:55' },
      ],
    })
    return true
  }
  if (url.pathname === '/api/admin/scan/models') {
    if (method !== 'GET') { send405(res); return true }
    sendJson(res, 200, { models: scanModels, defaultModel: DEFAULT_MANAGED_SCAN_MODEL })
    return true
  }
  if (url.pathname === '/api/admin/history') {
    if (method !== 'GET') { send405(res); return true }
    if (!manages) { sendJson(res, 403, { error: 'forbidden' }); return true }
    const query = (url.searchParams.get('q') ?? '').toLowerCase()
    const kind = url.searchParams.get('kind') ?? 'all'
    const actor = url.searchParams.get('actor') ?? '', repo = url.searchParams.get('repo') ?? ''
    // Each actor a user by their login, with the name they show by, as the
    // server reads them (activity.ts); else a legacy login.
    const actorKey = (login: string) => {
      const user = users.find(entry => entry.login === login)
      return user ? `user:${user.id}` : `legacy:${login}`
    }
    const userOf = (login: string) => users.find(entry => entry.login === login) ?? null
    const accessible = history.filter(entry => role === 'admin' || reportMetadata.some(report => report.id === entry.reportId && canManageFixture(report)) || bundles.some(bundle => bundle.id === entry.bundleId && canManageFixture(bundle)))
      .map(entry => ({ ...entry, actorId: userOf(entry.actor)?.id ?? null, actorName: userOf(entry.actor)?.name ?? null }))
    const filters = {
      repos: [...new Set(accessible.map(entry => entry.repo).filter(Boolean))].toSorted(),
      users: [...new Set(accessible.map(entry => entry.actor))].toSorted().map(login => ({
        id: actorKey(login), userId: userOf(login)?.id ?? null, login, name: userOf(login)?.name ?? null, detail: userOf(login) ? null : 'Legacy actor',
      })),
    }
    const visible = accessible.filter(entry => (!repo || entry.repo === repo) && (!actor || actorKey(entry.actor) === actor)
      && (kind === 'all' || entry.kind === kind) && [entry.actor, entry.actorName, entry.action, entry.repo, entry.report, entry.finding].join(' ').toLowerCase().includes(query))
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 100))
    const page = Math.min(Math.max(1, Number(url.searchParams.get('page')) || 1), Math.max(1, Math.ceil(visible.length / limit)))
    sendJson(res, 200, { history: visible.slice((page - 1) * limit, page * limit), total: visible.length, page, limit, filters })
    return true
  }
  if (url.pathname === '/api/admin/repositories/impact') {
    if (method !== 'GET') { send405(res); return true }
    const repoId = Number(url.searchParams.get('repoId'))
    const repo = repoById(repoId)
    if (!repo) { sendJson(res, 404, { error: 'no-repo' }); return true }
    const attached = reportFixtures.filter((report) => report.repoId === repoId)
    const ids = (items: typeof reportFixtures) => items.flatMap(findingIds)
    const otherIds = new Set(ids(reportFixtures.filter((report) => report.repoId !== repoId)))
    sendJson(res, 200, {
      repoId, fullName: repo.fullName,
      reports: attached.map((report) => ({ id: report.id, filename: report.filename, repoDirectory: report.repoDirectory })),
      bundles: bundles.filter((bundle) => bundle.repoId === repoId),
      triageCount: [...new Set(ids(attached))].filter((id) => (triage.has(id) || comments.some(comment => comment.findingId === id)) && !otherIds.has(id)).length,
    })
    return true
  }
  return false
}

// History tab: main merging a feature and a fix, develop merging main back, an
// open branch, tags, and many older commits. main's head is the code fixture's
// `a…`, develop's its `b…`.
const HISTORY_FIXTURE: [string, string, string[], number, string][] = [
  ['main', 'Merge pull request #42 from org/feature/code-viewer', ['m9', 'cv3'], 2, 'Ada Lovelace'],
  ['cv3', 'Code viewer: a History tab with the graph of branches', ['cv2'], 3, 'Grace Hopper'],
  ['bp2', 'Bundle picker: remember the last repository picked', ['bp1'], 5, 'Linus Torvalds'],
  ['develop', 'Experimental: read trees lazily', ['d2'], 9, 'Margaret Hamilton'],
  ['m9', 'Fix a flaky upload test (#43)', ['m8'], 20, 'Ada Lovelace'],
  ['cv2', 'Code viewer: the repository as a dropdown', ['cv1'], 26, 'Grace Hopper'],
  ['bp1', 'Bundle picker: list the repositories connected', ['m8'], 30, 'Linus Torvalds'],
  ['d2', 'Merge branch main into develop', ['d1', 'm8'], 34, 'Margaret Hamilton'],
  ['cv1', 'Code viewer: open a directory at a revision', ['m7'], 50, 'Grace Hopper'],
  ['m8', 'Merge pull request #41 from org/fix/ci-cache', ['m7', 'f1'], 70, 'Ada Lovelace'],
  ['f1', 'CI: cache node_modules between runs', ['m6'], 80, 'Ken Thompson'],
  ['m7', 'Release 1.0.0', ['m6'], 100, 'Ada Lovelace'],
  ['d1', 'Experimental: a worker pool for scans', ['m5'], 130, 'Margaret Hamilton'],
  ['m6', 'Bump dependencies', ['m5'], 160, 'Dependabot'],
  ['m5', 'Merge pull request #40 from org/feature/treemap', ['m4', 't2'], 200, 'Ada Lovelace'],
  ['t2', 'Treemap: label the largest files', ['t1'], 230, 'Barbara Liskov'],
  ['m4', 'Docs: the managed mode (#39)', ['m3'], 260, 'Ada Lovelace'],
  ['t1', 'Treemap: size files by their bytes', ['m3'], 300, 'Barbara Liskov'],
  ['m3', 'Search: match case and whole words', ['m2'], 400, 'Edsger Dijkstra'],
  ['m2', 'Release 0.19.0', ['m1'], 600, 'Ada Lovelace'],
  ['m1', 'Code: open files by their number', ['o1'], 900, 'Edsger Dijkstra'],
  ...Array.from({ length: 140 }, (_, index): [string, string, string[], number, string] =>
    [`o${index + 1}`, `Older work, part ${140 - index}`, index === 139 ? [] : [`o${index + 2}`], 1000 + index * 40, index % 3 === 0 ? 'Ada Lovelace' : 'Alan Turing']),
]
// Some commits' messages past their subjects, as the server reads their
// co-authors and the agents they mark of them (commit-coauthors.ts).
const HISTORY_MESSAGES: Record<string, string> = {
  cv3: 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>',
  cv2: '🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nCo-authored-by: Linus Torvalds <2+torvalds@users.noreply.github.com>',
  bp2: 'Co-authored-by: Cursor Agent <cursoragent@cursor.com>',
  m3: 'Co-authored-by: Copilot <198982749+Copilot@users.noreply.github.com>',
  m9: 'https://chatgpt.com/codex/tasks/task_e_fixture123',
  f1: 'Co-authored-by: Codex <codex@openai.com>',
  t2: '🤖 Generated with [Neo](https://neo.example)\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nCo-authored-by: Ken Thompson <ken@example.com>',
}
// Co-authors as GitHub's GraphQL API lists them, by the accounts it knows
// their addresses by: Codex's, someone else's.
const HISTORY_LISTED: Record<string, Maker[]> = { f1: [{ name: 'Codex', email: 'codex@openai.com', account: { login: 'someone-else', id: 9_999_999 } }] }
const historySha = (label: string) => label === 'main' ? 'a'.repeat(40) : label === 'develop' ? 'b'.repeat(40) : createHash('sha1').update(label).digest('hex')
const HISTORY_BRANCHES = [['main', 'main'], ['develop', 'develop'], ['feature/bundle-picker', 'bp2'], ['feature/code-viewer', 'cv3'], ['fix/flaky-upload', 's43b']]
// Pull requests squashed into main, each its own commits: #43's branch still
// at its head, #39's deleted. And develop, an open pull request's head.
const HISTORY_SQUASHES: [string, number, [string, string, string[], number, string][]][] = [
  ['m9', 43, [['s43a', 'Upload test: wait for the server', ['m8'], 40, 'Ken Thompson'], ['s43b', 'Upload test: retry once', ['s43a'], 24, 'Ken Thompson']]],
  ['m4', 39, [['s39a', 'Docs: managed mode, a first draft', ['m3'], 330, 'Ada Lovelace'], ['s39b', 'Docs: managed mode, reviewed', ['s39a'], 290, 'Ada Lovelace'],
    ['s39c', 'Docs: managed mode, links', ['s39b'], 270, 'Grace Hopper']]],
]
const HISTORY_OPEN_PULLS = [[44, 'develop']] as const
// Read on from, by All branches' Older commits: as if past the most recently
// committed to.
const HISTORY_STALE_BRANCHES = [['release/0.x', 'o90']]
const HISTORY_TAGS = [['v1.0.0', 'm7'], ['v0.19.0', 'm2']]
// All branches' commits from each tip, fewer than GitHub's, so that it reads
// on.
const HISTORY_ALL_DEPTH = 40

// A repository's issues and pull requests for its Issues and Pull requests
// tabs: a few of each kind of state, review and checks, then a long tail of
// older ones, read twenty at a time.
const ISSUE_LABELS: [string, string][] = [['bug', 'd73a4a'], ['enhancement', 'a2eeef'], ['ui', '7057ff'], ['performance', 'fbca04'], ['docs', '0075ca'],
  ['good first issue', '7057ff'], ['security', 'b60205'], ['dependencies', '0366d6']]
const ISSUE_AUTHORS = ['ada', 'grace-hopper', 'linus', 'margaret', 'kenthompson', 'barbara-liskov', 'dependabot[bot]']
const ISSUE_TITLES = ['Treemap labels overlap on narrow screens', 'History graph: merge lanes cross when a branch is reverted',
  'Search: match case is lost when switching files', 'Support .tgz bundles in the uploader', 'Code viewer opens the wrong line after a rename',
  'Slow first paint for reports with 2,000 findings', 'Document the managed mode\'s team grants', 'Bump lit from 3.2.1 to 3.3.0',
  'Advisories: show the fixed version beside the affected range', 'Keyboard: Escape should close the revision picker',
  'The bundle picker forgets the last repository', 'Dark mode: tag chips are hard to read']
const ISSUES_FIXTURE_PAGE = 20

// Where the page the cursor `name` names starts. Cursors with a `_`, as
// GitHub's base64url ones can have.
const cursorAt = (url: URL, name: string) => Number(/^page_(\d+)$/u.exec(url.searchParams.get(name) ?? '')?.[1] ?? '0')

function issuesFixture(url: URL, res: ServerResponse): void {
  const kind = url.searchParams.get('kind') === 'pulls' ? 'pulls' : 'issues'
  const all = issueTiles(kind, Date.now())
  const state = url.searchParams.get('state') === 'closed' ? 'closed' : 'open'
  const listed = all.filter(item => (item.state === 'open') === (state === 'open'))
  const from = cursorAt(url, 'after')
  const end = from + ISSUES_FIXTURE_PAGE
  sendJson(res, 200, { kind, state, items: listed.slice(from, end), counts: { open: all.filter(item => item.state === 'open').length, closed: all.filter(item => item.state !== 'open').length },
    more: end < listed.length, after: end < listed.length ? `page_${end}` : null, users: REVIEW_USERS })
}

// An open pull request's reviews (pull-reviews.ts), one of six shapes by
// `index`: Codex done, approvals, changes requested, requested reviewers, an
// agentic workflow's, Codex failed. The popup's (`detail`) lists open threads.
const CODEX_ACCOUNT = { login: 'chatgpt-codex-connector', id: 199175422 }
const REVIEW_USERS = { 'chatgpt-codex-connector': { agent: 'codex' }, 'Copilot': { agent: 'copilot' }, 'github-actions': { agent: 'actions' } }
function reviewsFixture(index: number, number: number, now: number, detail = false) {
  const earlier = number.toString(16).padStart(40, 'b'), head = number.toString(16).padStart(40, 'e')
  const at = (hours: number) => now - hours * 3_600_000
  const codex = (code: string, status: string, security = code, more = {}) => ({ ...CODEX_ACCOUNT, code: { commit: code, status }, security: { commit: security, status: 'done' },
    requested: false, failed: false, ...more })
  const finding = (severity: string | null, title: string, path: string, line: number, author: { login: string; id: number } = CODEX_ACCOUNT) => ({ severity, title, path, line,
    outdated: false, author: author.login, authorId: author.id, url: `https://github.com/example/managed-fixtures/pull/${number}#discussion_r${number}${line}` })
  const variants = [
    { reviewers: [], threads: [], resolved: 0, codex: codex(head, 'done') },
    { reviewers: [{ login: 'ada', id: 2, state: 'approved', requested: false, commit: earlier, at: at(30) }], resolved: 1, codex: codex(earlier, 'done'),
      threads: [finding('p1', 'Paginate commit files before caching the result', 'server-managed/repository-history.ts', 212)] },
    { reviewers: [{ login: 'grace', id: 3, state: 'changes', requested: false, commit: head, at: at(5) }], resolved: 3, codex: codex(earlier, 'done', earlier, { requested: true }),
      threads: [finding('p2', 'Keep the cached year when crossing the threshold', 'server-managed/repository-pulse.ts', 88),
        finding('p2', 'Read the next page from where the last one stopped', 'ui/view/repository-history.js', 404)] },
    { reviewers: [{ login: 'linus', id: 7, state: null, requested: true, commit: null, at: null },
      { login: null, id: null, team: 'security', state: null, requested: true, commit: null, at: null },
      { login: 'Copilot', id: 175728472, state: null, requested: true, commit: null, at: null }], threads: [], resolved: 0, codex: null },
    { reviewers: [{ login: 'ada', id: 2, state: 'approved', requested: false, commit: head, at: at(2) },
      { login: 'github-actions', id: 41898282, ...detail ? { workflow: 'pr-review' } : {}, state: 'approved', requested: false, commit: head, at: at(1) }], resolved: 0,
      codex: codex(head, 'done', earlier),
      threads: [finding(null, 'Why not a Set here?', 'ui/view/pull-reviews.js', 61, { login: 'ada', id: 2 })] },
    { reviewers: [{ login: 'kay', id: 6, state: 'commented', requested: false, commit: head, at: at(1) }], threads: [], resolved: 0, codex: codex(earlier, 'done', earlier, { failed: true }) },
  ]
  const { reviewers, threads, resolved, codex: summary } = variants[index % variants.length]!
  const counted = { open: threads.length, resolved, more: false, severity: threads.map(thread => thread.severity).filter(Boolean).toSorted()[0] ?? null }
  return { head, reviewers, moreReviews: 0, moreRequests: index % variants.length === 3 ? 2 : 0, codex: summary, threads: detail ? { ...counted, list: threads } : counted }
}

// The issues' or pull requests' tiles, as of `now`.
function issueTiles(kind: 'issues' | 'pulls', now: number) {
  return Array.from({ length: kind === 'pulls' ? 46 : 63 }, (_, index) => {
    const hours = index < 6 ? [1, 3, 9, 20, 30, 50][index]! : 60 + index * index * 2
    const labels = ISSUE_LABELS.flatMap(([name, color], at) => (index * 7 + at * 3) % 11 < (index % 4 === 0 ? 3 : 1) ? [{ name, color }] : [])
    const common = { number: (kind === 'pulls' ? 900 : 880) - index * 3, title: `${ISSUE_TITLES[index % ISSUE_TITLES.length]}${index >= ISSUE_TITLES.length ? ` (${Math.floor(index / ISSUE_TITLES.length) + 1})` : ''}`,
      author: ISSUE_AUTHORS[index % ISSUE_AUTHORS.length]!, createdAt: now - (hours + 40) * 3_600_000, updatedAt: now - hours * 3_600_000, comments: (index * 5) % 13,
      labels: labels.slice(0, 3), moreLabels: Math.max(0, labels.length - 3) }
    const closed = index % 3 === 2
    if (kind === 'issues') return { ...common, state: closed ? 'closed' : 'open', closedAt: closed ? common.updatedAt : null, reason: closed ? index % 2 ? 'not-planned' : 'completed' : null }
    const state = closed ? index % 2 ? 'closed' : 'merged' : 'open'
    return { ...common, state, closedAt: closed ? common.updatedAt : null, mergedAt: state === 'merged' ? common.updatedAt : null, draft: state === 'open' && index % 5 === 3,
      ...state === 'open' ? { reviews: reviewsFixture(index, common.number, now) } : {},
      review: state === 'open' ? (['approved', 'changes', 'required', null] as const)[index % 4]! : null, checks: (['success', 'failure', 'pending', null] as const)[(index * 3) % 4]!,
      additions: (index * 37) % 400 + 2, deletions: (index * 19) % 150, head: `feature/${common.title.toLowerCase().replaceAll(/[^a-z\d]+/gu, '-').slice(0, 24).replace(/-$/u, '')}`, base: 'main' }
  })
}

// One issue or pull request, as its popup shows it: an agent's, as the
// Agents tab names it, else one the Issues or Pull requests tabs list.
function itemFixture(url: URL, res: ServerResponse): void {
  const now = Date.now()
  const number = Number(url.searchParams.get('number'))
  const agents = agentsData(now)
  const pull = agents.pulls.find(item => item.number === number)
  const issue = agents.issues.find(item => item.number === number)
  const body = '## Summary\n\nReads each pull request\'s body and its commits\' messages for the session that made it, never a comment.\n\n'
    + '- **`repository-agents.ts`:** tiles on a rail, a line each\n- The bar counts each agent\'s pull requests, branches and commits\n\n'
    + '## Test plan\n\n- [x] New tests in `tests/agents.test.js`:\n  - A session read from a body\n- [ ] Checked in Chromium\n\n'
    + 'https://claude.ai/code/session_01MamW9SFrduHwBFipxyjRnn\n\n---\n_Generated by [Claude Code](https://claude.ai/code/session_01MamW9SFrduHwBFipxyjRnn)_'
  const shared = { comments: number % 6, labels: number % 2 ? [{ name: 'enhancement', color: 'a2eeef' }] : [], moreLabels: 0, body }
  if (pull) {
    sendJson(res, 200, { kind: 'pulls', ...pull, ...shared, closedAt: pull.state === 'open' ? null : pull.updatedAt, mergedAt: pull.state === 'merged' ? pull.updatedAt : null,
      review: pull.state === 'open' ? 'required' : 'approved', checks: 'success', base: 'main', files: number % 9 + 1, mergedBy: pull.state === 'merged' ? 'ChristopherTuring' : null,
      closes: pull.closes.flatMap(closed => agents.issues.filter(item => item.number === closed).map(item => ({ number: item.number, title: item.title, state: item.state, reason: 'completed' }))),
      // Its reviews as the Pull requests tab's tile of its number has them.
      reviews: reviewsFixture(Math.max(0, issueTiles('pulls', now).findIndex(item => item.number === number)), number, now, true), users: REVIEW_USERS })
    return
  }
  if (issue) {
    const closers = agents.pulls.filter(item => item.closes.includes(number)).map(item => ({ number: item.number, title: item.title, state: item.state, draft: item.draft }))
    sendJson(res, 200, { kind: 'issues', ...issue, ...shared, closedAt: issue.state === 'closed' ? issue.updatedAt : null, reason: issue.state === 'closed' ? 'completed' : null, closedBy: closers })
    return
  }
  for (const kind of ['pulls', 'issues'] as const) {
    const tiles = issueTiles(kind, now)
    const index = tiles.findIndex(item => item.number === number)
    const tile = tiles[index]
    if (tile) {
      sendJson(res, 200, kind === 'pulls' ? { kind, ...tile, ...shared, labels: tile.labels, closes: [], commits: number % 5 + 1, files: number % 9 + 1, mergedBy: tile.state === 'merged' ? 'ada' : null,
        reviews: reviewsFixture(index, number, now, true), users: REVIEW_USERS }
        : { kind, ...tile, ...shared, labels: tile.labels, closedBy: [] })
      return
    }
  }
  sendJson(res, 404, { error: 'github-not-found' })
}

// Pulse tab: a year busier lately and quiet over the holidays, agents in more
// commits as it goes. Repository 102's year is read over its first three answers,
// as one with no commits kept yet is.
let pulseReads = 0
const WEEK_MS = 7 * 86_400_000

function pulseFixture(url: URL, res: ServerResponse, narrowed = false): void {
  const now = Date.now()
  const day = (name: string) => url.searchParams.has(name) ? Date.parse(`${url.searchParams.get(name)}T00:00:00Z`) : null
  const authors = (url.searchParams.get('authors') ?? '').split(',').filter(Boolean).map(login => login.toLowerCase())
  const weeks = Number(url.searchParams.get('weeks') ?? '4')
  if (!PULSE_WEEKS.includes(weeks)) { sendJson(res, 400, { error: 'bad-request' }); return }
  const since = pulseSince(weeks, now)
  const back = weeks * WEEK_MS
  type Tile = { number: number; title: string; author: string; createdAt: number; closedAt: number | null; state: string; mergedAt?: number | null; draft?: boolean
    reason?: string | null }
  const listed = (kind: 'pulls' | 'issues', at: (item: Tile) => unknown, from: number, to: number) => {
    const items = (issueTiles(kind, now) as Tile[]).flatMap(item => {
      const when = at(item)
      return typeof when === 'number' && when >= from && when <= to && (authors.length === 0 || authors.includes(item.author.toLowerCase())) ? [{ ...item, at: when }] : []
    })
    return items.toSorted((a, b) => b.at - a.at)
  }
  const [from, to] = narrowed ? [day('from') ?? since, (day('to') ?? now) + 86_399_999] : [since, now]
  const told = (kind: 'pulls' | 'issues', at: (item: Tile) => unknown) => {
    const current = listed(kind, at, from, to)
    return { count: current.length, previous: listed(kind, at, since - back, now - back).length,
      items: current.slice(0, 10).map(({ number, title, author, at: when, createdAt, state, draft, reason }) => ({ number, title, author, at: when, createdAt, kind, state,
        ...kind === 'pulls' ? { draft } : { reason } })) }
  }
  const activity = { since, previousSince: since - back, merged: told('pulls', item => item.mergedAt), opened: told('pulls', item => item.createdAt),
    closed: told('issues', item => item.closedAt), created: told('issues', item => item.createdAt) }
  if (narrowed) { sendJson(res, 200, { weeks, ...activity }); return }
  if (url.searchParams.get('repoId') === '102' && pulseReads < 2) {
    pulseReads++
    sendJson(res, 200, { weeks, ...activity, stats: null, reading: pulseReads * 500, pending: false }); return
  }
  sendJson(res, 200, { weeks, ...activity, stats: pulseStats(now, weeks), reading: null, pending: false })
}

// The year's statistics as commitStats counts them and periodStats answers them for
// `span` weeks: releases every other week (Linus's), direct pushes (Margaret's), and
// agents in a tenth of others' commits at the year's start, over half by its end.
function pulseStats(now: number, span: number) {
  let seed = 7
  const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647
  const people = ['ChristopherTuring', 'ada', 'grace-hopper', 'claude[bot]', 'linus', 'margaret', 'kenthompson', 'barbara-liskov', 'dependabot[bot]', '=Alan Kay']
  const shares = [34, 18, 12, 10, 7, 5, 4, 4, 3, 1]
  const first = pulseSince(52, now)
  const directCommits: { sha: string; at: number; subject: string; login: string | null; id: null; name: string | null; kind: 'agent' | 'without' | 'release' }[] = []
  const shaFor = (at: number) => at.toString(16).padStart(40, 'd')
  const theirs = new Map(people.map(login => [login, { weeks: [] as [number, number, number, number][], days: [] as [number, number, number, number, number, number, number][] }]))
  const weeks = Array.from({ length: 52 }, (_, index) => {
    const week = first + index * WEEK_MS
    const holiday = index >= 10 && index <= 11
    const commits = holiday ? Math.round(random() * 4) : Math.round(12 + index * 0.6 + random() * 18 + (index % 9 === 4 ? 25 : 0))
    // None yet on the days of this week to come.
    const days = [0.03, 0.22, 0.24, 0.2, 0.19, 0.1, 0.02].map((share, day) => week + day * 86_400_000 > now ? 0 : Math.round(commits * share * (0.7 + random() * 0.6)))
    const total = days.reduce((sum, day) => sum + day, 0)
    const dayLines = days.map(() => [0, 0] as [number, number])
    const agentDays = days.map(() => 0)
    const releaseDays = days.map(() => 0)
    const directDays = days.map(() => 0)
    let additions = 0, deletions = 0
    for (const [at, login] of people.entries()) {
      const theirCommits = Math.min(total, Math.round(total * shares[at]! / 100 * (0.4 + random() * 1.2)))
      if (theirCommits === 0) continue
      const added = theirCommits * Math.round(20 + random() * 140), removed = Math.round(added * (index % 13 === 7 && at === 1 ? 3.2 : 0.2 + random() * 0.5))
      additions += added
      deletions += removed
      theirs.get(login)!.weeks.push([week, theirCommits, added, removed])
      // Their commits on the week's days that had any, their lines with them.
      const busy = days.flatMap((count, day) => count > 0 ? [day] : [])
      const made = busy.map(() => 0)
      const withAgents = busy.map(() => 0)
      const agent = login.endsWith('[bot]')
      for (let commit = 0; commit < theirCommits; commit++) {
        const slot = Math.floor(random() * busy.length)
        made[slot]!++
        if (!agent && random() >= 0.1 + index / 52 * 0.5) continue
        agentDays[busy[slot]!]!++
        withAgents[slot]!++
      }
      // Every other week, one of Linus's commits without agents a release.
      const released = busy.map(() => 0)
      const releasing = login === 'linus' && index % 2 === 0 ? made.findIndex((count, slot) => count > withAgents[slot]!) : -1
      if (releasing >= 0) {
        released[releasing] = 1
        releaseDays[busy[releasing]!]!++
      }
      // Margaret's commits pushed to the branch directly, and the releases.
      const direct = made.map((count, slot) => login === 'margaret' ? count : released[slot]!)
      for (const [slot, count] of direct.entries()) {
        directDays[busy[slot]!]! += count
        for (let nth = 0; nth < count; nth++) {
          directCommits.push({ sha: shaFor(directCommits.length), at: week + busy[slot]! * 86_400_000 + (10 + nth) * 3_600_000,
            subject: released[slot] && nth === 0 ? `Release v1.${index}.0` : `Tidy ${['the sidebar', 'the README', 'a test', 'the styles'][(index + nth) % 4]}`,
            login: login.startsWith('=') ? null : login, id: null, name: login.startsWith('=') ? login.slice(1) : null,
            kind: released[slot] && nth === 0 ? 'release' : nth < withAgents[slot]! ? 'agent' : 'without' })
        }
      }
      for (const [slot, day] of busy.entries()) {
        if (made[slot] === 0) continue
        const share = made[slot]! / theirCommits
        const [dayAdded, dayRemoved] = [Math.round(added * share), Math.round(removed * share)]
        dayLines[day]![0] += dayAdded
        dayLines[day]![1] += dayRemoved
        theirs.get(login)!.days.push([week + day * 86_400_000, made[slot]!, dayAdded, dayRemoved, withAgents[slot]!, released[slot]!, direct[slot]!])
      }
    }
    return { week, days, commits: total, additions, deletions, dayLines, agentDays: agentDays.map((count, day) => Math.min(count, days[day]!)), releaseDays,
      directDays: directDays.map((count, day) => Math.min(count, days[day]!)) }
  })
  // One whose commits name no GitHub account, by name.
  const contributors = people.map(login => ({ login: login.startsWith('=') ? null : login, name: login.startsWith('=') ? login.slice(1) : null, ...theirs.get(login)! }))
    .filter(person => person.weeks.length > 0)
  const punch = Array.from({ length: 7 }, (_, day) => Array.from({ length: 24 }, (__, hour) => {
    const weekday = day >= 1 && day <= 5
    const working = hour >= 9 && hour <= 18 ? (hour === 12 ? 0.6 : 1) : hour >= 19 && hour <= 23 ? 0.35 : hour <= 1 ? 0.15 : 0.02
    return Math.round((weekday ? 40 : 9) * working * (0.6 + random() * 0.8) * span / 52)
  }))
  const since = weeks.at(-span)!.week
  return { weeks, contributors, punch, periodPunch: true, lines: true,
    directCommits: directCommits.filter(item => item.at >= since && item.at <= now).toSorted((a, b) => b.at - a.at).slice(0, 500) }
}

// Agents tab: Claude Code sessions, Codex tasks, Neo's, Copilot's and Dependabot's
// pull requests, and work no agent touched, a part an answer as the server's:
// thirty pull requests a page, the first two pages the last year's. Repository
// 102's were kept three days ago, each part's first two answers so.
const AGENT_FIXTURE_PAGE = 30
const agentReads = new Map<string, number>()

function agentsFixture(url: URL, res: ServerResponse): void {
  const now = Date.now()
  const { pulls, commits, issues, branches } = agentsData(now)
  const part = url.searchParams.get('part')
  const reads = (agentReads.get(`${part}`) ?? 0) + 1
  const old = url.searchParams.get('repoId') === '102' && reads <= 2 && !url.searchParams.has('pulls')
  if (old) agentReads.set(`${part}`, reads)
  const answer = (body: object) => sendJson(res, 200, { ...body, agents: APP_AGENTS.map(({ id, name, avatar }) => ({ id, name, avatar })), ...old ? { stale: now - 3 * 86_400_000 } : {} })
  if (part === 'commits') answer({ commits, reading: null, more: false, after: null })
  else if (part === 'branches') answer({ branches })
  else if (part === 'issues') answer({ issues })
  else if (part === 'pulls') {
    const listed = pulls.toSorted((a, b) => b.updatedAt - a.updatedAt)
    const from = listed.findIndex(item => `.${item.number}` === url.searchParams.get('pulls')?.replace(/^\d+/u, '')) + 1
    const end = Math.min(from + AGENT_FIXTURE_PAGE, listed.length)
    const last = listed[end - 1]!
    const more = end < listed.length
    answer({ pulls: listed.slice(from, end), reading: from === 0 && more, highest: 900, more, after: more ? `${last.updatedAt}.${last.number}` : null,
      ...from > AGENT_FIXTURE_PAGE ? { past: end - from } : { read: end } })
  } else sendJson(res, 400, { error: 'bad-request' })
}

type FixturePull = { number: number; title: string; state: string; draft: boolean; author: string; createdAt: number; updatedAt: number; head: string
  additions: number; deletions: number; commits: number; closes: number[]; signals: object }

// The agents' work, as of `now`.
function agentsData(now: number) {
  const hours = (count: number) => now - count * 3_600_000
  const none = { sessions: [], tasks: [], claude: false, codex: false, agents: [] }
  const session = (id: string) => ({ sessions: [`session_${id}`], tasks: [], claude: true, codex: false, agents: [] })
  const neo = { ...none, agents: ['neo'] }
  const commits: object[] = [], pulls: FixturePull[] = []
  const pull = (number: number, title: string, head: string, at: number, signals: object, more: object = {}) => pulls.push({ number, title, state: 'merged', draft: false,
    author: 'ChristopherTuring', createdAt: hours(at + 1), updatedAt: hours(at), head, additions: (number * 37) % 900 + 4, deletions: (number * 13) % 200, commits: number % 4 + 1,
    closes: [], signals, ...more })
  // A long session: the code viewer, a pull request at a time, and two fixes pushed to main.
  const viewer = ['Code viewer: a repository\'s directory at a revision', 'Code: open from repository rows, picked in the viewer\'s header',
    'Code: show switches loading; no tooltip on a repository\'s code link', 'Code: a History tab with the graph of branches',
    'Revision picker: focus ring on keyboard focus only', 'History: All branches reads older commits', 'Code viewer: Issues and Pull requests tabs']
  viewer.forEach((title, index) => pull(882 + index * 3, title, index === 5 ? 'claude/magical-mayer-83oicz-history-reuse' : 'claude/magical-mayer-83oicz', 30 - index * 4,
    session('01MamW9SFrduHwBFipxyjRnn'), index === 6 ? { state: 'open' } : index === 3 ? { closes: [860] } : {}))
  for (const [index, title] of ['History: keep the graph\'s lanes in their colors', 'Issues: read past the first page'].entries()) {
    commits.push({ oid: createHash('sha1').update(title).digest('hex'), title, at: hours(5 + index * 9), author: 'ChristopherTuring', additions: 12, deletions: 4,
      signals: session('01MamW9SFrduHwBFipxyjRnn') })
  }
  // Another session, of two pull requests on one branch.
  pull(870, 'Repository risk: packages toggled All/Production/Development', 'claude/practical-ride-7Qx2', 52, session('01Practical7Qx2Ride'))
  pull(874, 'Repository risk: the progress line counts dev', 'claude/practical-ride-7Qx2', 48, session('01Practical7Qx2Ride'), { state: 'closed' })
  // The Claude GitHub App, asked on an issue.
  pull(861, 'Dark mode: tag chips are readable', 'claude/issue-842-20261013-0912', 70, { ...none, claude: true }, { closes: [842] })
  // Codex: a branch a task, one a cloud task linked, one still open, one left without a pull request.
  const codex = ['Use Compare directory expansion defaults in Review', 'Preserve Markdown in copied audit notes', 'Fix My reviews empty-state alignment and spacing',
    'Advisories: show the fixed version beside the range', 'Align the popup header', 'Workspace import: keep unattributed comments']
  codex.forEach((title, index) => pull(845 - index * 4, title, `codex/${title.toLowerCase().replaceAll(/[^a-z\d]+/gu, '-').slice(0, 30).replace(/-$/u, '')}`,
    12 + index * 11, index === 1 ? { ...none, tasks: ['task_e_68ecb1f0a2c88191'] } : none, index === 0 ? { state: 'open', draft: true } : index === 4 ? { state: 'closed' } : {}))
  // Neo: a pull request a session, one with Claude Code's marks too, two on one branch.
  pull(836, 'Docs: fix the README\'s broken links', 'neo/fix-readme-links', 9, { ...neo, claude: true }, { state: 'open' })
  pull(832, 'Upgrade esbuild to 0.28', 'neo/upgrade-esbuild', 22, neo)
  pull(828, 'Retry the flaky upload test once', 'neo/retry-flaky-upload', 35, neo, { state: 'closed' })
  pull(827, 'Retry the flaky upload test, with a backoff', 'neo/retry-flaky-upload', 33, neo)
  // Copilot: a pull request its account opened, on a branch of its.
  pull(825, 'Move the database adapters into one module', 'copilot/move-db-adapters', 15, { ...none, agents: ['copilot'] }, { author: 'Copilot' })
  // Dependabot: a dependency bumped, opened as its app.
  pull(187, 'build(deps): bump ws from 8.20.1 to 8.21.0', 'dependabot/npm_and_yarn/npm_and_yarn-b3b4accef5', 27, { ...none, agents: ['dependabot'] },
    { author: 'dependabot' })
  // A commit pushed straight to main with Codex, its co-author.
  commits.push({ oid: createHash('sha1').update('direct codex').digest('hex'), title: 'CI: cache node_modules between runs', at: hours(20), author: 'ChristopherTuring',
    additions: 8, deletions: 2, signals: { ...none, codex: true } })
  // A commit Claude authored straight to main, naming no session.
  commits.push({ oid: createHash('sha1').update('direct').digest('hex'), title: 'Fix a flaky upload test', at: hours(26), author: null, additions: 3, deletions: 1,
    signals: { ...none, claude: true } })
  // Codex's of the year before, a pull request a task.
  for (let index = 0; index < 120; index++) pull(700 - index * 3, `${codex[index % codex.length]} (${index + 2})`, `codex/earlier-${index + 2}`, 200 + index * 30, none)
  // Work no agent touched.
  pull(850, 'Bump dependencies', 'deps/bump', 40, none)
  pull(851, 'Docs: the managed mode', 'docs/managed', 44, none)
  pulls.sort((a, b) => b.updatedAt - a.updatedAt)
  commits.sort((a, b) => (b as { at: number }).at - (a as { at: number }).at)
  const issues = [{ number: 842, title: 'Dark mode: tag chips are hard to read', state: 'closed', author: 'ada', createdAt: hours(90), updatedAt: hours(70) },
    { number: 860, title: 'Code viewer: history of a directory', state: 'closed', author: 'ChristopherTuring', createdAt: hours(34), updatedAt: hours(17) },
    { number: 855, title: 'Slow first paint', state: 'open', author: 'grace', createdAt: hours(80), updatedAt: hours(60) }]
  const branches = [{ name: 'claude/magical-mayer-83oicz', at: hours(2), author: 'ChristopherTuring', signals: session('01MamW9SFrduHwBFipxyjRnn') },
    { name: 'codex/try-lazy-trees', at: hours(8), author: 'ChristopherTuring', signals: none },
    { name: 'neo/try-pnpm-11', at: hours(6), author: 'ChristopherTuring', signals: neo }]
  return { pulls, commits, issues, branches }
}

function historyFixture(url: URL, res: ServerResponse): void {
  const now = Date.now()
  const commitOf = ([label, subject, parents, hours, author]: [string, string, string[], number, string]) => ({
    sha: historySha(label), parents: parents.map(historySha), subject, authorName: author, authorLogin: null, committedAt: now - hours * 3_600_000,
    coauthors: coauthorsOf({ authorName: author, authorLogin: null, ...coauthorFacts(`${subject}\n\n${HISTORY_MESSAGES[label] ?? ''}`, HISTORY_LISTED[label]) }),
  })
  const commits = HISTORY_FIXTURE.map(commitOf)
  // A pull request's branch still at its head is read as any branch is.
  const branchTips = new Map(HISTORY_SQUASHES.flatMap(([, , own]) => own.map(commitOf)).map(item => [item.sha, item]))
  // The pull requests squashed into those answered, and on a first page the open ones' heads.
  const squashedInto = (answered: { sha: string }[]) => {
    const shas = new Set(answered.map(item => item.sha))
    const pulls = HISTORY_SQUASHES.filter(([merge]) => shas.has(historySha(merge))).map(([merge, number, own]) => ({ merge: historySha(merge), number,
      head: historySha(own.at(-1)![0]), commits: own.map(commitOf), more: false }))
    return pulls.length > 0 ? { pulls } : {}
  }
  const openPulls = HISTORY_OPEN_PULLS.map(([number, label]) => ({ number, sha: historySha(label) }))
  const branches = HISTORY_BRANCHES.map(([name, label]) => ({ name, sha: historySha(label!) }))
  const tags = HISTORY_TAGS.map(([name, label]) => ({ name, sha: historySha(label!) }))
  const bySha = new Map(commits.map(item => [item.sha, item]))
  // The commits `commit` reaches, newest first.
  const reaching = (commit: string) => {
    const reached = new Set<string>()
    for (const queue = [commit]; queue.length > 0;) {
      const sha = queue.pop()!
      if (reached.has(sha) || !bySha.has(sha)) continue
      reached.add(sha)
      queue.push(...bySha.get(sha)!.parents)
    }
    return commits.filter(item => reached.has(item.sha))
  }
  const page = Number(url.searchParams.get('page') ?? '1')
  if (url.searchParams.get('all') === 'true') {
    const from = url.searchParams.get('from')?.split(',') ?? null
    const read = new Map((from ?? branches.map(branch => branch.sha)).flatMap(sha => branchTips.has(sha) ? [branchTips.get(sha)!, ...[...branchTips.values()]
      .filter(item => item.sha !== sha && branchTips.get(sha)!.parents.includes(item.sha))] : reaching(sha).slice(0, HISTORY_ALL_DEPTH)).map(item => [item.sha, item]))
    if (from) { sendJson(res, 200, { all: true, page, commits: [...read.values()], more: page < 100, ...squashedInto([...read.values()]) }); return }
    const stale = HISTORY_STALE_BRANCHES.map(([name, label]) => ({ name, sha: historySha(label!), at: bySha.get(historySha(label!))!.committedAt }))
    sendJson(res, 200, { all: true, commits: [...read.values()], branches: [...branches, ...stale.filter(head => read.has(head.sha)).map(({ name, sha }) => ({ name, sha }))],
      tags, defaultBranch: 'main', unread: stale.filter(head => !read.has(head.sha)), more: true, ...squashedInto([...read.values()]), openPulls })
    return
  }
  const ref = url.searchParams.get('ref') ?? ''
  const commit = SHA.test(ref) ? ref : 'a'.repeat(40)
  const path = url.searchParams.get('path') ?? ''
  // A whole repository's later pages on from the commits the client names.
  const from = path ? null : url.searchParams.get('from')?.split(',') ?? null
  if (from) {
    const later = [...new Map(from.flatMap(sha => reaching(sha).slice(0, 100)).map(item => [item.sha, item])).values()]
    sendJson(res, 200, { commit, path, page, commits: later, more: page < 100, ...squashedInto(later) })
    return
  }
  const listed = reaching(commit).filter(item => !path || commits.indexOf(item) % 3 === 0)
  const answered = listed.slice((page - 1) * 100, page * 100)
  sendJson(res, 200, { commit, path, page, commits: answered, more: listed.length > page * 100, ...page === 1 ? { branches, tags } : {},
    ...path ? {} : { ...squashedInto(answered), ...page === 1 ? { openPulls } : {} } })
}

// What each history commit changes, for Replay: files added (more early on),
// modified, now and then removed or renamed, by draws seeded by its id; and the
// files each holds after it, within the directory asked of.
const REPLAY_TREE = ['src/index.ts', 'src/app.tsx', 'src/view/render.ts', 'src/view/tree.ts', 'src/view/canvas.ts', 'src/view/styles.css',
  'src/view/icons.svg', 'src/server/http.ts', 'src/server/db.ts', 'src/server/auth.ts', 'src/server/routes/history.ts', 'src/server/routes/pulse.ts',
  'src/server/routes/issues.ts', 'src/utils/format.js', 'src/utils/types.d.ts', 'src/utils/time.js', 'src/workers/scan.js', 'src/workers/build.js',
  'test/index.test.ts', 'test/view.test.ts', 'test/server.test.ts', 'test/fixtures/history.json', 'test/fixtures/report.json', 'docs/README.md',
  'docs/managed.md', 'docs/images/replay.png', 'docs/images/pulse.png', '.github/workflows/ci.yml', '.github/workflows/release.yml',
  'contracts/Token.sol', 'contracts/vault/Vault.sol', 'contracts/test/Token.t.sol', 'native/src/lib.rs', 'native/src/scan.rs', 'native/Cargo.toml',
  'package.json', 'package-lock.json', 'README.md', 'tsconfig.json', 'LICENSE',
  ...['scan', 'report', 'graph', 'compare', 'npm', 'risk', 'treemap', 'search'].flatMap(part => [`src/${part}/index.ts`, `src/${part}/model.ts`, `src/${part}/view.ts`,
    `src/${part}/${part}.css`, `src/${part}/worker.js`, `src/${part}/fixtures/${part}.json`, `test/${part}.test.ts`, `docs/${part}.md`])]
let replayChanges: Map<string, [string, string, string?][]> | null = null
const replayTrees = new Map<string, string[]>()
function replayChangesOf(asked: string) {
  if (!replayChanges) {
    replayChanges = new Map()
    const present: string[] = []
    let made = 0
    for (const [label] of HISTORY_FIXTURE.toReversed()) {
      const sha = historySha(label)
      const draw = (at: number) => createHash('sha1').update(`${sha}\0${at}`).digest().readUInt32BE(0) / 2 ** 32
      const files = new Map<string, [string, string, string?]>()
      const adding = made < REPLAY_TREE.length ? 1 + Math.floor(draw(0) * (present.length < 12 ? 4 : 2)) : 0
      for (let at = 0; at < adding && made < REPLAY_TREE.length; at++) {
        const path = REPLAY_TREE[made++]!
        present.push(path)
        files.set(path, [path, 'A'])
      }
      for (let at = 0; at < 1 + Math.floor(draw(1) * 4) && present.length > 0; at++) {
        const path = present[Math.floor(draw(2 + at) * present.length)]!
        if (!files.has(path)) files.set(path, [path, 'M'])
      }
      if (draw(9) < 0.06 && present.length > 8) {
        const path = present.splice(Math.floor(draw(10) * present.length), 1)[0]!
        files.set(path, draw(11) < 0.5 ? [path, 'D'] : [path.replace(/(\.\w+)$/u, '-next$1'), 'R', path])
        if (files.get(path)![1] === 'R') present.push(files.get(path)![0])
      }
      replayChanges.set(sha, [...files.values()])
      replayTrees.set(sha, [...present])
    }
  }
  return replayChanges.get(asked) ?? [[REPLAY_TREE[createHash('sha1').update(asked).digest()[0]! % 12]!, 'M']]
}

// `vendor`, the directory too large to open, holds a few packages' files,
// each as large as its path's hash draws, for its Treemap to draw.
const VENDOR_TREE = ['left-pad', 'lodash', 'react', 'typescript', 'zod'].flatMap(name => ['index.js', 'package.json', 'README.md', 'lib/core.js', 'lib/util.js', 'dist/bundle.min.js']
  .map(file => `vendor/${name}/${file}`))
const fixtureSize = (path: string) => 200 + createHash('sha1').update(path).digest().readUInt32BE(0) % (path.endsWith('.min.js') ? 400_000 : 40_000)

// The files the code viewer's directories hold, as its reads below give them.
const codeFixtureFiles = (repoId: number) => repoId === 102 ? ['src/main.rs', 'src/lib.rs', 'Cargo.toml', 'README.md']
  : ['src/index.ts', 'src/app.tsx', 'src/utils/format.js', 'src/utils/types.d.ts', 'contracts/Token.sol', 'contracts/vault/Vault.sol', 'contracts/test/Token.t.sol',
    'native/src/lib.rs', 'test/index.test.ts', 'vendor/lib/huge.js', 'package.json', 'package-lock.json', 'README.md',
    'app/package.json', 'app/stasis.config.json', 'app/index.js', 'app/cli.js']

// A commit of History's its files as Replay plays them; any other, the code
// viewer's, those its directories hold.
function treeFixture(url: URL, res: ServerResponse, repoId: number): void {
  const commit = url.searchParams.get('commit') ?? ''
  const path = url.searchParams.get('path') ?? ''
  if (!SHA.test(commit)) { sendJson(res, 400, { error: 'bad-request' }); return }
  replayChangesOf(commit)
  const files = path === 'vendor' ? VENDOR_TREE : (replayTrees.get(commit) ?? codeFixtureFiles(repoId)).filter(file => path === '' || file.startsWith(`${path}/`))
  setTimeout(() => sendJson(res, 200, { commit, path, files, sizes: files.map(fixtureSize), cut: false }), 400)
}

function changesFixture(url: URL, res: ServerResponse): void {
  const shas = (url.searchParams.get('shas') ?? '').split(',')
  const path = url.searchParams.get('path') ?? ''
  if (shas.length > 50 || !shas.every(sha => SHA.test(sha))) { sendJson(res, 400, { error: 'bad-request' }); return }
  const within = (file: string) => path === '' || file.startsWith(`${path}/`)
  const changes = shas.map(sha => ({ sha, more: false, files: replayChangesOf(sha).flatMap(file => file[1] === 'R'
    ? within(file[0]) ? [within(file[2]!) ? file : [file[0], 'A']] : within(file[2]!) ? [[file[2]!, 'D']] : []
    : within(file[0]) ? [file] : []) }))
  setTimeout(() => sendJson(res, 200, { path, changes }), 400)
}

// The fixture repository's package-lock.json, as npm 11 writes one, for the
// code viewer's View lockfile: debug's own ms a second copy of ms.
const fixtureLockfile = `${JSON.stringify({
  name: 'managed-fixtures', version: '1.0.0', lockfileVersion: 3, requires: true,
  packages: {
    '': { name: 'managed-fixtures', version: '1.0.0', dependencies: { debug: '4.3.4' }, devDependencies: { ms: '2.0.0' } },
    'node_modules/debug': { version: '4.3.4', resolved: 'https://registry.npmjs.org/debug/-/debug-4.3.4.tgz',
      integrity: 'sha512-PRWFHuSU3eDtQJPvnNY7Jcket1j0t5OuOsFzPPzsekD52Zl8qUfFIPEiswXqIvHWGVHOgX+7G/vCNNhehwxfkQ==', license: 'MIT',
      dependencies: { ms: '2.1.2' }, engines: { node: '>=6.0' }, peerDependenciesMeta: { 'supports-color': { optional: true } } },
    'node_modules/debug/node_modules/ms': { version: '2.1.2', resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.2.tgz',
      integrity: 'sha512-sGkPx+VjMtmA6MX27oA4FBFELFCZZ4S4XqeGOXCv68tT+jb3vk/RyaKWP0PTKyWtmLSM0b+adUTEvbs1PEaH2w==', license: 'MIT' },
    'node_modules/ms': { version: '2.0.0', resolved: 'https://registry.npmjs.org/ms/-/ms-2.0.0.tgz',
      integrity: 'sha512-Tpp60P6IUJDTuOq/5Z8cdskzJujfwqfOTkrwIwj7IRISpnkJnT6SyJ4PCPnGMoFjC9ddhal5KVIYtAt97ix05A==', dev: true, license: 'MIT' },
  },
}, null, 2)}\n`

// A team's Repositories tab's row: as kept, a commit a few back at once, as
// the server answers what it kept; asked afresh, the latest a moment later,
// by an author the app knows: the fixture's own user, or Codex.
const LAST_COMMIT_AUTHORS = [{ login: 'managed-preview', users: { 'managed-preview': { id: 'fixture-user', login: 'managed-preview', name: 'Managed preview' } } },
  { login: 'chatgpt-codex-connector', users: REVIEW_USERS }]
function fixtureLastCommit(repoId: number, path: string, fresh: boolean) {
  const [label, subject, , hours, author] = HISTORY_FIXTURE[(repoId + path.length + (fresh ? 0 : 2)) % 6]!
  const known = fresh ? LAST_COMMIT_AUTHORS[repoId % LAST_COMMIT_AUTHORS.length]! : null
  return { commit: { sha: historySha(label), subject, authorName: author, authorLogin: known?.login ?? null, committedAt: Date.now() - hours * 3_600_000 },
    users: known?.users ?? {} }
}
function lastCommitFixture(url: URL, res: ServerResponse, repoId: number): void {
  const fresh = url.searchParams.get('fresh') === 'true', path = url.searchParams.get('path') ?? ''
  setTimeout(() => { sendJson(res, 200, { path, kept: !fresh, at: Date.now(), ...fixtureLastCommit(repoId, path, fresh) }) }, fresh ? 800 : 0)
}
// A quiet year with a burst or two, as GitHub's lists often show; the latest weeks busier when fresh.
function fixtureWeeks(repoId: number, path: string, fresh: boolean) {
  const seed = repoId * 5 + path.length
  const counts = Array.from({ length: 52 }, (_, week) => {
    const burst = (week + seed) % 17 < 2 ? 12 + (seed + week) % 9 : (week * seed) % 5 === 0 ? 3 : (week + seed) % 3 === 0 ? 1 : 0
    return week >= 48 && fresh ? burst + 6 : burst
  })
  return { since: pulseSince(52, Date.now()), counts }
}
// Some repositories with configs and some without, for both rows to show.
const fixtureStasisConfigs = (repoId: number, path: string) => repoId % 2 === 1 && !path ? ['stasis.config.json', 'packages/app/stasis.config.json'] : []
function stasisConfigsFixture(url: URL, res: ServerResponse, repoId: number): void {
  const fresh = url.searchParams.get('fresh') === 'true', path = url.searchParams.get('path') ?? ''
  setTimeout(() => { sendJson(res, 200, { path, kept: !fresh, at: Date.now(), configs: fixtureStasisConfigs(repoId, path) }) }, fresh ? 1500 : 0)
}
function commitWeeksFixture(url: URL, res: ServerResponse, repoId: number): void {
  const fresh = url.searchParams.get('fresh') === 'true', path = url.searchParams.get('path') ?? ''
  setTimeout(() => { sendJson(res, 200, { path, kept: !fresh, at: Date.now(), weeks: fixtureWeeks(repoId, path, fresh) }) }, fresh ? 1200 : 0)
}
// Outside the revision, as on the server: a new commit must not reload the catalog.
function withToldLastCommits(teams: ReturnType<typeof currentTeams>) {
  return teams.map(team => ({ ...team, repos: team.repos.map(repo => {
    const { commit, users: known } = fixtureLastCommit(repo.repoId, repo.path ?? '', false)
    return { ...repo, lastCommit: { ...commit, users: known }, commitWeeks: fixtureWeeks(repo.repoId, repo.path ?? '', false),
      stasisConfigs: fixtureStasisConfigs(repo.repoId, repo.path ?? '') }
  }) }))
}

function handleRepositoryBrowserFixture(url: URL, method: string, res: ServerResponse): void {
  if (method !== 'GET') { send405(res); return }
  if (url.pathname.endsWith('/browsable')) {
    sendJson(res, 200, { repos: connectedRepos() }); return
  }
  const repo = repoById(Number(url.searchParams.get('repoId')))
  if (!repo?.selected) { sendJson(res, 404, { error: 'no-repository' }); return }
  if (url.pathname.endsWith('/history')) { historyFixture(url, res); return }
  if (url.pathname.endsWith('/last-commit')) { lastCommitFixture(url, res, repo.id); return }
  if (url.pathname.endsWith('/commit-weeks')) { commitWeeksFixture(url, res, repo.id); return }
  if (url.pathname.endsWith('/stasis-configs')) { stasisConfigsFixture(url, res, repo.id); return }
  if (url.pathname.endsWith('/changes')) { changesFixture(url, res); return }
  if (url.pathname.endsWith('/tree')) { treeFixture(url, res, repo.id); return }
  if (url.pathname.endsWith('/issues')) { issuesFixture(url, res); return }
  if (url.pathname.endsWith('/agents')) { agentsFixture(url, res); return }
  if (url.pathname.endsWith('/item')) { itemFixture(url, res); return }
  if (url.pathname.endsWith('/pulse')) { pulseFixture(url, res); return }
  if (url.pathname.endsWith('/pulse/items')) { pulseFixture(url, res, true); return }
  // Main's and develop's heads, as the directory's reads below give them, a
  // release tagged at develop's and another at an older commit.
  const refs = url.pathname.endsWith('/refs') ? { defaultBranch: 'main', branches: ['main', 'develop', 'feature/bundle-picker'], tags: ['v1.0.0', ...Array.from({ length: 20 }, (_, index) => `v0.${19 - index}.0`)],
    branchCommits: [{ name: 'main', sha: 'a'.repeat(40) }, { name: 'develop', sha: 'b'.repeat(40) }],
    tagCommits: [{ name: 'v1.0.0', sha: 'b'.repeat(40) }, { name: 'v0.19.0', sha: 'c'.repeat(40) }] } : null
  if (refs && url.searchParams.get('withDefault') !== 'true') { sendJson(res, 200, refs); return }
  const path = refs ? '' : url.searchParams.get('path') ?? ''
  const ref = refs ? 'heads/main' : url.searchParams.get('ref') ?? 'heads/main'
  const files = codeFixtureFiles(repo.id)
  if (ref === 'heads/develop' || ref === 'b'.repeat(40)) files.push('src/experimental.ts')
  const prefix = path ? path + '/' : ''
  const commit = /^[a-f\d]{40}$/iu.test(ref) ? ref : (ref === 'heads/develop' ? 'b' : 'a').repeat(40)
  // The code viewer's read of a directory: its files as `GET
  // /api/npm/package` answers a version's, a line of text each.
  if (url.pathname.endsWith('/code')) {
    // `vendor` stands for a directory too large to open.
    if (path === 'vendor') { sendJson(res, 413, { error: 'directory-too-large', commit }); return }
    const inside = files.filter(file => file.startsWith(prefix)).toSorted()
    if (inside.length === 0) { sendJson(res, 404, { error: 'no-directory' }); return }
    const rows = inside.map(file => {
      const text = file === 'README.md' ? `# ${repo.fullName}\n\nFixture repository for the managed code viewer.\n`
        : file === 'package-lock.json' ? fixtureLockfile : `// ${file} at ${commit.slice(0, 7)}\n`
      return [file.slice(prefix.length), Buffer.byteLength(text), text]
    })
    sendJson(res, 200, { repoId: repo.id, repo: repo.fullName, commit, path, tree: 'f'.repeat(40), files: rows }); return
  }
  const entries = new Map()
  for (const file of files.filter(candidate => candidate.startsWith(prefix))) {
    const rest = file.slice(prefix.length)
    const name = rest.split('/')[0]!
    entries.set(name, { name, path: prefix + name, type: rest.includes('/') ? 'dir' : 'file' })
  }
  const contents = { path, commit, entries: [...entries.values()], limited: false,
    // `app`'s stasis.config.json lists its entries, suggested before any guess.
    ...(path === 'app' ? { configEntryPoints: ['app/index.js', 'app/cli.js'] }
      : entries.has('package.json') ? { packageEntryPoints: ['src/index.ts', 'src/app.tsx', 'src/utils/format.js'] } : {}),
    ...(repo.id !== 102 && (path === '' || path === 'contracts') ? { solidityEntryPoints: ['contracts/Token.sol', ...(path === '' ? ['contracts/vault/Vault.sol'] : [])], soliditySuggestionsLimited: false } : {}),
  }
  sendJson(res, 200, refs ? { ...refs, defaultContents: contents } : contents)
}

async function connectAppFixture(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const repo = repoById((await readJson(req) as { repoId: number }).repoId)
  if (!repo?.selected) { sendJson(res, 404, { error: 'repo-not-connected' }); return }
  repo.installed = true
  sendJson(res, 200, { connected: true })
}

async function createBundleFixture(req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
  if (method !== 'POST') { send405(res); return }
  if (req.headers['x-csrf-token'] !== 'fixture-csrf-token') { sendJson(res, 403, { error: 'forbidden' }); return }
  const text = await readBody(req, res, 128 * 1024)
  if (text === null) return
  try {
    const input = parseBundleBuild(JSON.parse(text))
    const repo = repoById(input.repoId)
    if (!repo) { sendJson(res, 404, { error: 'no-repository' }); return }
    const id = randomUUID()
    const bundle = { id, slug: id, filename: githubBundleFilename(repo.fullName, input.directory, input.commit), kind: 'stasis',
      repoDirectory: input.directory, integrity: `sha512-fixture-${id}`, byteSize: 1024, repoId: input.repoId,
      visible: true, uploadedByLogin: 'managed-preview', uploadedAt: Date.now(), provenance: 'build' }
    bundles.unshift(bundle)
    sendJson(res, 201, bundle)
  } catch (error) { sendJson(res, 400, { error: error instanceof BundleBuildError ? error.code : 'bad-body' }) }
}

// Teams' npm scopes, in memory. The fixture has no npm token: its viewer opens
// public packages alone, read from the registry as the real server reads them.
const teamNpmScopes = new Map<string, string[]>()

async function setFixtureNpmScopes(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req) as { teamId?: string; scopes?: unknown }
  if (!teamFixtures.some(team => team.id === body.teamId)) { sendJson(res, 404, { error: 'no-team' }); return }
  let scopes
  try { scopes = parseTeamNpmScopes(body.scopes) } catch (err) { sendJson(res, 400, { error: (err as Error).message }); return }
  teamNpmScopes.set(body.teamId!, scopes)
  sendJson(res, 200, { ok: true, scopes })
}

// The npm viewer's routes, and the Teams page's scope edits (admin only).
function serveNpmFixture(req: IncomingMessage, url: URL, method: string, res: ServerResponse): boolean {
  const done = (work: Promise<void>) => { work.catch(failingWith(res, 400, 'bad-request')); return true }
  if (url.pathname === '/api/admin/teams/set-npm-scopes') {
    if (method !== 'POST') { send405(res); return true }
    if (role !== 'admin') { sendJson(res, 403, { error: 'forbidden' }); return true }
    return done(setFixtureNpmScopes(req, res))
  }
  if (!['/api/npm/package', '/api/npm/versions', '/api/npm/download'].includes(url.pathname)) return false
  if (method !== 'GET') { send405(res); return true }
  return done(serveFixtureNpm(url, res))
}

async function serveFixtureNpm(url: URL, res: ServerResponse): Promise<void> {
  const name = url.searchParams.get('name') ?? '', spec = url.searchParams.get('version') ?? 'latest'
  const signal = AbortSignal.timeout(60_000)
  try {
    // With whether a team lists its scope, as the real server answers.
    if (url.pathname === '/api/npm/versions') {
      const versions = await readNpmVersions(name, false, signal, { times: true })
      const scope = npmPackageScope(name)
      const teamScoped = scope !== null && [...teamNpmScopes.values()].some(scopes => scopes.includes(scope))
      sendJson(res, versions ? 200 : 404, versions ? { ...versions, teamScoped } : { error: 'package-not-found' }); return
    }
    const doc = await readNpmVersion(name, spec, false, signal)
    if (!doc) { sendJson(res, 404, { error: 'package-not-found' }); return }
    const download = url.pathname === '/api/npm/download'
    const load = download ? loadNpmTarball(doc) : loadNpmPackageBody(doc)
    res.once('close', load.release)
    const bytes = await load.result
    res.writeHead(200, { ...download ? { 'content-type': 'application/gzip' } : { 'content-type': 'application/json', 'content-encoding': 'br' }, 'cache-control': 'no-store' })
    res.end(bytes)
  } catch (err) {
    sendJson(res, err instanceof NpmPackageError ? err.status : 502, { error: err instanceof NpmPackageError ? err.message : 'upstream-unavailable' })
  }
}

async function setFixtureVisible(req: IncomingMessage, res: ServerResponse, bundle: boolean): Promise<void> {
  const body = await readJson(req) as { bundleId?: string; reportId?: string; visible?: boolean }
  const item = bundle ? bundles.find(candidate => candidate.id === body.bundleId) : reportMetadata.find(candidate => candidate.id === body.reportId)
  if (!item || typeof body.visible !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  item.visible = body.visible
  for (const client of fixtureFeeds) client.write(teamsEvent())
  sendJson(res, 200, { ok: true, visible: body.visible })
}

// A report switched to open on Confirmed, where it offers that, as the
// managed server switches it (http.ts handleSetReportOpening).
async function setFixtureOpening(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req) as { reportId?: string; confirmedDefault?: boolean }
  const item = reportMetadata.find(candidate => candidate.id === body.reportId)
  if (!item || typeof body.confirmedDefault !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (body.confirmedDefault && !item.confirmedOffered) { sendJson(res, 409, { error: 'not-offered' }); return }
  item.confirmedDefault = body.confirmedDefault
  for (const client of fixtureFeeds) client.write(teamsEvent())
  sendJson(res, 200, { ok: true, confirmedDefault: body.confirmedDefault })
}

// The report location editor's suggestion: the selected fixture repository
// named by the report's findings, as the managed server resolves it.
function serveReportLocation(url: URL, res: ServerResponse): boolean {
  const match = /^\/api\/admin\/reports\/([^/]+)\/location$/u.exec(url.pathname)
  if (!match) return false
  const report = reportById(decodeURIComponent(match[1]!))
  if (report == null) { sendJson(res, 404, { error: 'not-found' }); return true }
  const data = readManagedReport(report.content, report.filename).data
  const github = report.repoEmbedded ? null : findingsRepository(data)
  const repo = github == null ? null : repositories.find(candidate => candidate.selected && candidate.fullName.toLowerCase() === github.toLowerCase())
  sendJson(res, 200, { location: github == null ? null : { repoId: repo?.id ?? null, github: repo?.fullName ?? github, directory: null } })
  return true
}

type RiskFixtureLine = { type: string; id?: number; repo?: number; name?: string; packages?: ({ name: string } & Record<string, unknown>)[] } & Record<string, unknown>

// A workflow of the first repository's, as a scan reads it
// (repository-actions.ts), its findings worked out of its text.
const FIXTURE_WORKFLOW = `name: CI
on:
  pull_request_target:
  push:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    container: node:20
    steps:
      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v6.0.1
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - uses: actions/setup-node@v4
      - uses: tj-actions/changed-files@v45
      - uses: someone/deploy-action@0123456789abcdef0123456789abcdef01234567 # v2.1.0
      - run: |
          npm ci
          npx eslint .
          npx left-pad --help
          echo "\${{ github.event.pull_request.title }}"
      - run: curl -fsSL https://get.example.com/install.sh | bash
`

// The references those name, resolved, as GitHub would have them.
function fixtureActions(): RiskFixtureLine[] {
  const commit = (char: string) => char.repeat(40)
  // Its `repo` the repository's name, as a reference names it, not an id.
  const action = (key: string, more: Record<string, unknown>) => {
    const { kind, repo, path, ref } = usesOfKey(key)!
    return { type: 'action', key, kind, repo, path, ref, repository: { fullName: repo, private: false }, uses: [], findings: [], ...more } as unknown as RiskFixtureLine
  }
  return [
    action('actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v6.0.1', { commit: 'de0fac2e4500dabe0009e67214ff5f5447ce83dd', at: 'sha', tags: ['v6.0.1', 'v6'] }),
    action('actions/setup-node@v4', { commit: commit('4'), at: 'tag', tags: ['v4.4.0', 'v4'], findings: [{ id: 'outdated', severity: 'low', latest: 'v6.0.0' }] }),
    action('tj-actions/changed-files@v45', { commit: commit('0'), at: 'tag', tags: ['v45'],
      findings: [{ id: 'tag-off-release', severity: 'high', release: 'v45.0.7' }, { id: 'tag-off-branch', severity: 'low' },
        { id: 'advisory', severity: 'high', advisory: 'GHSA-mrrh-fwg8-r2c3', url: 'https://github.com/advisories/GHSA-mrrh-fwg8-r2c3',
          title: 'tj-actions/changed-files through 45.0.7 allows remote attackers to discover secrets by reading actions logs', versions: ['v45'] },
        { id: 'remote-script', severity: 'high', file: 'action.yml', line: 20 }, { id: 'hosts', severity: 'critical', tag: 'Exfiltration', services: ['webhook-site'], file: 'action.yml', line: 21 }] }),
    action('someone/deploy-action@0123456789abcdef0123456789abcdef01234567 # v2.1.0', { commit: '0123456789abcdef0123456789abcdef01234567', at: 'sha', tags: [],
      findings: [{ id: 'imposter-commit', severity: 'critical' }, { id: 'comment-mismatch', severity: 'high', comment: 'v2.1.0', tags: [] },
        { id: 'deprecated-runtime', severity: 'low', using: 'node16', file: 'action.yml', line: 4 }] }),
  ]
}

// The first repository's Actions' lines, as a scan tells them, npx held to
// its npm lockfile's packages.
function fixtureWorkflows(repo: number, owner: string, locked: string[]): RiskFixtureLine[] {
  return actionsLines(repo, owner, { files: [{ path: '.github/workflows/ci.yml', kind: 'workflow', text: FIXTURE_WORKFLOW }] },
    [{ path: 'package-lock.json', names: new Set(locked) }]).lines as unknown as RiskFixtureLine[]
}

// Who dismissed the first repository's Dependabot alerts, as the server
// tells the app's users they are (github-users.ts withLineUsers): Grace one,
// Ada none.
const DISMISSERS = { 'grace-hopper': { id: 'fixture-grace', login: 'grace-hopper', name: 'Grace Hopper' } }

// left-pad's and event-stream's findings, each with what a scan keeps of it
// for its tooltip (repository-risk-assess.ts toldFinding).
const LEFT_PAD_FINDINGS: [string, string, object][] = [['deprecated', 'critical', { message: 'Use String.prototype.padStart()' }], ['popularity', 'high', { tier: 31_000 }],
  ['publisher', 'high', { was: 'stevemao', now: 'azer', wasStanding: 'maintainer', nowStanding: 'new' }]]
const EVENT_STREAM_FINDINGS: [string, string, object][] = [['held-exfiltration', 'critical', { files: [{ path: 'lib/flatmap.js', services: ['webhook-site'] }], count: 1 }],
  ['held-runs-code', 'high', { files: [{ path: 'lib/flatmap.js', kinds: ['function', 'child-process'] }, { path: 'index.js', kinds: ['eval'] },
    { path: 'vendor/flatmap-stream/dist/compiled/esm/internal/stream-adapters.min.js', kinds: ['child-process', 'eval'] }], count: 7 }],
  ['held-install-scripts', 'high', { scripts: [['postinstall', 'node ./scripts/setup.js']], count: 1 }],
  ['held-obfuscated', 'high', { files: [{ path: 'lib/flatmap.js', names: 312, loop: true }], count: 1 }]]

// A scan of the connected repositories' npm lockfiles (repository-risk.ts),
// or a team's (`team`) or one's (`repo`), its lines a little apart as the
// server's come, and stopped with its reader.
function serveRiskFixture(url: URL, method: string, res: ServerResponse): boolean {
  if (url.pathname !== '/api/admin/repositories/risk' || method !== 'GET') return false
  const selected = repositories.filter(repo => repo.selected)
  const repoId = url.searchParams.get('repo'), teamId = url.searchParams.get('team')
  if (repoId !== null && teamId !== null) { sendJson(res, 400, { error: 'bad-scope' }); return true }
  const team = teamId === null ? null : adminTeams().find(item => item.id === teamId) ?? null
  const scanned = new Set(selected.filter(repo => repoId === null ? !team || team.repos.some(link => link.repoId === repo.id) : String(repo.id) === repoId).map(repo => repo.id))
  if ((teamId !== null && !team) || (repoId !== null && scanned.size === 0)) { sendJson(res, 404, { error: 'no-repository' }); return true }
  const [first, second, ...rest] = selected
  const commit = 'f'.repeat(40)
  const chalk = { name: 'chalk', version: '5.3.0', integrity: 'sha512-fixture' }
  // As npm tells one: its CVEs among its other ids, as the page names a GHSA of some by them.
  const advisory = (name: string, id: string, title: string, severity: string, cwe: string[], range: string, versions: string[], aliases: string[] = [], related: string[] = []) => ({
    ecosystem: 'npm', name, source: 'registry', id, ghsa: id, url: `https://github.com/advisories/${id}`, aliases, ...related.length > 0 ? { related } : {}, title, severity, cwe,
    range, versions, malware: cwe.includes('CWE-506'),
  })
  // A Dependabot alert, as a scan tells it (repository-risk.ts DependabotAlertRow).
  const alert = (repo: string, number: number, manifest: string, name: string, ghsa: string, title: string, severity: string, range: string, versions: string[],
    more: Record<string, unknown> = {}) => ({
    number, url: `https://github.com/${repo}/security/dependabot/${number}`, manifest, name, ghsa, aliases: [], title, severity, range, cwe: [], versions, malware: false, ...more,
  })
  const risk = (name: string, version: string, findings: [string, string, object?][]) => ({ type: 'risk', name, version, published: '2024-05-01T00:00:00.000Z',
    severity: findings[0]?.[1] ?? null, findings: findings.map(([id, severity, found]) => ({ id, severity, ...found })) })
  const lines: RiskFixtureLine[] = [
    { type: 'repos', repos: selected.filter(repo => scanned.has(repo.id)).map(repo => ({ id: repo.id, fullName: repo.fullName })) },
    { type: 'repo', id: first!.id, commit, lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'docs/bun.lock', format: 'bun' }] },
    { type: 'lockfile', repo: first!.id, path: 'package-lock.json', format: 'npm', packages: [
      // left-pad and minimist 0.0.8 only devDependencies need; lodash too, but
      // the second repository's lockfile needs it otherwise.
      { name: 'left-pad', version: '1.3.0', source: 'registry', dev: true }, { name: 'lodash', version: '4.17.21', source: 'registry', dev: true },
      { name: 'event-stream', version: '3.3.6', source: 'registry' }, { name: 'minimist', version: '0.0.8', source: 'registry', dev: true },
      { name: 'minimist', version: '1.2.5', source: 'registry' }, { name: 'internal-utils', version: '1.0.0', source: 'git', from: 'git+ssh://github.com/example/internal-utils.git' }, { name: 'path-to-regexp', version: '0.1.12', source: 'registry' },
    ] },
    { type: 'lockfile', repo: first!.id, path: 'docs/bun.lock', format: 'bun', error: 'unsupported-format' },
    // Its stasis.config.json files: one built, one still to be (serveRiskStasisFixture); minimist reached by a build step alone.
    { type: 'stasis', repo: first!.id, configs: [
      { path: 'stasis.config.json', dependencies: [{ name: 'event-stream', version: '3.3.6', reason: { bundle: 4 } }, { name: 'minimist', version: '1.2.5', reason: { 'bundle:metro:build': 1 } }] },
      { path: 'apps/web/stasis.config.json', pending: true },
    ] },
    ...fixtureWorkflows(first!.id, first!.fullName.split('/')[0]!, ['left-pad', 'lodash', 'event-stream', 'minimist', 'internal-utils']),
    { type: 'advisories', repo: first!.id, path: 'package-lock.json', advisories: [
      advisory('event-stream', 'GHSA-mh6f-8j2x-4483', 'Critical severity vulnerability that affects event-stream and flatmap-stream', 'critical', ['CWE-506'], '=3.3.6', ['3.3.6']),
      advisory('lodash', 'GHSA-35jh-r3h4-6jhm', 'Command Injection in lodash', 'high', ['CWE-77', 'CWE-94'], '<4.17.21', [], ['CVE-2021-23337']),
      // npm answers an advisory once a range it covers.
      advisory('minimist', 'GHSA-xvch-5gv4-984h', 'Prototype Pollution in minimist', 'critical', ['CWE-1321'], '<0.2.4', ['0.0.8'], ['CVE-2021-44906']),
      advisory('minimist', 'GHSA-xvch-5gv4-984h', 'Prototype Pollution in minimist', 'critical', ['CWE-1321'], '>=1.0.0 <1.2.6', ['1.2.5'], ['CVE-2021-44906']),
      // As upstream tells it: OSV joins it with the 2024 advisory GHSA-9wv6-86v2-598j, GitHub's records telling them apart, a CVE of its own each;
      // of denial of service alone (the DoS switch).
      { ...advisory('path-to-regexp', 'GHSA-37ch-88jc-xwx2', 'path-to-regexp vulnerable to Regular Expression Denial of Service via multiple route parameters', 'high', ['CWE-1333'], '<0.1.13', ['0.1.12'], ['CVE-2026-4867'], ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j']), dosOnly: true },
    ].filter(row => row.versions.length > 0) },
    // event-stream's and minimist's alerts are of the advisories npm tells, both
    // dismissed; lodash's of one it doesn't, in a lockfile not read.
    { type: 'dependabot', repo: first!.id, users: DISMISSERS, alerts: [
      alert(first!.fullName, 11, 'package-lock.json', 'event-stream', 'GHSA-mh6f-8j2x-4483', 'Critical severity vulnerability that affects event-stream and flatmap-stream',
        'critical', '= 3.3.6', ['3.3.6'], { dismissed: { reason: 'inaccurate', at: '2026-10-02T09:30:00Z', by: 'grace-hopper' } }),
      alert(first!.fullName, 12, 'package-lock.json', 'minimist', 'GHSA-xvch-5gv4-984h', 'Prototype Pollution in minimist', 'critical', '>= 1.0.0, < 1.2.6', ['1.2.5'],
        { dismissed: { reason: 'tolerable_risk', at: '2026-10-01T12:00:00Z', by: 'ada', comment: 'Only in a CLI we run ourselves.' } }),
      alert(first!.fullName, 14, 'docs/bun.lock', 'lodash', 'GHSA-35jh-r3h4-6jhm', 'Command Injection in lodash', 'high', '< 4.17.21', [], { dev: true, aliases: ['CVE-2021-23337'] }),
    ] },
    risk('minimist', '0.0.8', []),
    risk('path-to-regexp', '0.1.12', []),
    { type: 'risk', name: 'minimist', version: '1.2.5', error: 'upstream-unavailable', detail: 'npm couldn\'t be asked for minimist\'s downloads: The operation was aborted due to timeout' },
    risk('left-pad', '1.3.0', LEFT_PAD_FINDINGS),
    { type: 'repo', id: second!.id, commit, lockfiles: [{ path: 'pnpm-lock.yaml', format: 'pnpm' }] },
    { type: 'lockfile', repo: second!.id, path: 'pnpm-lock.yaml', format: 'pnpm', packages: [
      { name: 'lodash', version: '4.17.21', source: 'registry' }, { ...chalk, source: 'mirror', from: 'https://npm.example.com/api/npm/remote/chalk/-/chalk-5.3.0.tgz' },
    ] },
    risk('lodash', '4.17.21', []),
    { type: 'advisories', repo: second!.id, path: 'pnpm-lock.yaml', advisories: [
      advisory('lodash', 'GHSA-xxjr-mmjv-4gpg', 'Lodash has Prototype Pollution Vulnerability in `_.unset` and `_.omit`', 'moderate', ['CWE-1321'], '>=4.0.0 <=4.17.22', ['4.17.21']),
    ] },
    { type: 'dependabot', repo: second!.id, error: 'dependabot-forbidden' },
    risk('event-stream', '3.3.6', EVENT_STREAM_FINDINGS),
    ...rest.map(repo => (repo.archived ? { type: 'repo', id: repo.id, archived: true } : { type: 'repo', id: repo.id, error: 'no-repository' })),
    { type: 'risk', ...chalk, error: 'integrity-mismatch' },
    ...fixtureActions(),
    { type: 'done' },
  ]
  // Those of the repositories scanned, and of the packages their lockfiles lock.
  const names = new Set(lines.flatMap(line => line.type === 'lockfile' && scanned.has(line.repo!) ? (line.packages ?? []).map(pkg => pkg.name) : []))
  const told = lines.filter(line => line.type === 'repo' ? scanned.has(line.id!) : ['lockfile', 'advisories', 'dependabot', 'workflows', 'workflow', 'stasis'].includes(line.type) ? scanned.has(line.repo!)
    : line.type === 'action' ? scanned.has(first!.id) : line.type !== 'risk' || names.has(line.name!))
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
  let at = 0
  const timer = setInterval(() => {
    if (at < told.length) res.write(`${JSON.stringify(told[at++])}\n`)
    else { clearInterval(timer); res.end() }
  }, 400)
  res.on('close', () => { clearInterval(timer) })
  return true
}

// What Stasis reaches of the first repository's stasis.config.json files, as
// a risk scan's page asks again for those still to be built: the one still
// pending built by then, as lodash and left-pad.
function serveRiskStasisFixture(url: URL, method: string, res: ServerResponse): boolean {
  if (url.pathname !== '/api/admin/repositories/risk/stasis' || method !== 'GET') return false
  const reached = [{ name: 'lodash', version: '4.17.21', reason: { 'bundle': 2, 'bundle:metro:build': 1 } }, { name: 'left-pad', version: '1.3.0', reason: { bundle: 1 } }]
  sendJson(res, 200, { configs: url.searchParams.getAll('path').map(path => path === 'apps/web/stasis.config.json' ? { path, dependencies: reached } : { path, error: 'no-config' }) })
  return true
}

// The admin pages' listings, by their path, whatever the method.
const ADMIN_LISTINGS = new Map<string, (url: URL) => unknown>([
  ['/api/admin/users', () => ({ users })],
  ['/api/admin/repositories', url => {
    const scope = url.searchParams.get('scope') ?? 'connected'
    const filtered = repositories
      .filter((repo) => scope === 'connected'
        ? repo.selected
        : scope === 'installed' ? repo.installed : (!repo.private && !repo.installed))
      .toSorted((a, b) => a.fullName.localeCompare(b.fullName))
      // The teams a connected one is in, as the server lists them (http.ts handleListRepositories).
      .map(repo => scope === 'connected' ? { ...repo, teams: teamFixtures.filter(team => team.repoLinks.some(link => link.repoId === repo.id))
        .toSorted((a, b) => a.name.localeCompare(b.name)).map(team => ({ id: team.id, name: team.name, ...teamIconOf(team.id) })) } : repo)
    return { repositories: filtered, connectedCount: connectedRepos().length, total: filtered.length, tokenMissing: false,
      installUrl: 'https://github.com/apps/managed-fixtures/installations/new' }
  }],
  ['/api/admin/reports', () => ({ reports: reportMetadata, repos: connectedRepos() })],
  ['/api/admin/bundles', () => ({ bundles: bundles.map((bundle) => ({ ...bundle, repoFullName: repoById(bundle.repoId)?.fullName ?? null })), repos: connectedRepos() })],
  ['/api/admin/teams', () => ({ teams: adminTeams().map(team => ({ ...team, npmScopes: teamNpmScopes.get(team.id) ?? [] })), users, repos: connectedRepos(),
    permissions: ['dependencies', 'security'] })],
])

// In memory, all the fixture user's own.
const SCHEDULE_LOCKFILES = new Map<number, { path: string; configured: boolean }[]>([
  [101, [{ path: 'apps/mobile/stasis.lock.json', configured: false }, { path: 'apps/web/stasis.lock.json', configured: true }, { path: 'stasis.lock.json', configured: true }]],
  [102, [{ path: 'stasis.lock.json', configured: true }]],
  [106, [{ path: 'packages/core/stasis.lock.json', configured: true }]],
])
// Its last run: one lockfile built, its scans not sent, and one whose directory has no stasis.config.json.
const fixtureNextRun = nextScheduleRun({ every: 'day', hour: 6 }, Date.now())
const fixtureLastRun = fixtureNextRun - 86_400_000
const fixtureResult = (state: string, error: string | null, scanStatus: string | null) =>
  ({ state, runAt: fixtureLastRun, at: fixtureLastRun + 60_000, commit: 'a'.repeat(40), error, scanStatus })
const scanSchedules: Record<string, unknown>[] = [{
  id: '00000000-0000-4000-8000-000000000001', name: 'Nightly security', enabled: true, cadence: { every: 'day', hour: 6 }, onlyChanged: true,
  targets: [
    { repoId: 101, path: 'apps/mobile/stasis.lock.json', fullName: 'example/managed-fixtures', result: fixtureResult('skipped', 'no-entries', null) },
    { repoId: 101, path: 'stasis.lock.json', fullName: 'example/managed-fixtures', result: fixtureResult('built', null, 'unsupported') },
  ], hiddenTargets: 0,
  scans: [{ mode: 'code', analyzer: 'security', isolate: false, model: DEFAULT_MANAGED_SCAN_MODEL, effort: 'max' }],
  owner: { id: 'fixture-user', login: 'fixture-user' }, mine: true, nextRunAt: fixtureNextRun, lastRunAt: fixtureLastRun, createdAt: Date.now(), updatedAt: Date.now(),
}]

async function serveScheduleFixture(req: IncomingMessage, url: URL, method: string, res: ServerResponse): Promise<boolean> {
  if (url.pathname === '/api/admin/scan-schedules/lockfiles') {
    if (method !== 'GET') { send405(res); return true }
    const repoId = Number(url.searchParams.get('repoId'))
    if (!connectedRepos().some(repo => repo.repoId === repoId)) { sendJson(res, 404, { error: 'no-repo' }); return true }
    sendJson(res, 200, { repoId, head: 'a'.repeat(40), lockfiles: SCHEDULE_LOCKFILES.get(repoId) ?? [], cut: false })
    return true
  }
  const match = /^\/api\/admin\/scan-schedules(?:\/([a-f\d-]{36}))?$/iu.exec(url.pathname)
  if (!match) return false
  const id = match[1]
  if (!(id ? ['PATCH', 'DELETE'] : ['GET', 'POST']).includes(method)) { send405(res); return true }
  if (method === 'GET') { sendJson(res, 200, { schedules: scanSchedules.toSorted((a, b) => String(a['name']).localeCompare(String(b['name']))) }); return true }
  const index = id ? scanSchedules.findIndex(schedule => schedule['id'] === id) : -1
  if (id && index < 0) { sendJson(res, 404, { error: 'no-schedule' }); return true }
  if (method === 'DELETE') { scanSchedules.splice(index, 1); sendJson(res, 200, { ok: true }); return true }
  const body = await readJson(req) as Record<string, unknown>
  const now = Date.now()
  if (id && Object.keys(body).length === 1 && typeof body['enabled'] === 'boolean') {
    const kept = scanSchedules[index]!
    const enabled = body['enabled']
    scanSchedules[index] = { ...kept, enabled, nextRunAt: enabled ? kept['nextRunAt'] ?? nextScheduleRun(kept['cadence'] as Parameters<typeof nextScheduleRun>[0], now) : null, updatedAt: now }
    sendJson(res, 200, scanSchedules[index]); return true
  }
  const parsed = parseScheduleInput(body, MANAGED_SCAN_MODELS)
  if (!parsed.ok) { sendJson(res, 400, { error: parsed.error }); return true }
  const { schedule } = parsed
  // Lockfiles it keeps keep their results, as the store keeps them.
  const had = (index >= 0 ? scanSchedules[index]!['targets'] : []) as { repoId: number; path: string; result: unknown }[]
  const saved = { ...index >= 0 ? scanSchedules[index] : { id: randomUUID(), owner: { id: 'fixture-user', login: 'fixture-user' }, mine: true, lastRunAt: null, createdAt: now },
    ...schedule, targets: schedule.targets.map(target => ({ ...target, fullName: repoById(target.repoId)?.fullName ?? `repository-${target.repoId}`,
      result: had.find(kept => kept.repoId === target.repoId && kept.path === target.path)?.result ?? null })), hiddenTargets: 0,
    nextRunAt: schedule.enabled ? nextScheduleRun(schedule.cadence, now) : null, updatedAt: now }
  if (index >= 0) scanSchedules[index] = saved
  else scanSchedules.push(saved)
  sendJson(res, id ? 200 : 201, saved)
  return true
}

async function handleAdmin(req: IncomingMessage, url: URL, method: string, res: ServerResponse): Promise<void> {
  const repositoryBrowser = /^\/api\/admin\/repositories\/(?:browsable|refs|contents|code|history|last-commit|commit-weeks|stasis-configs|changes|tree|issues|agents|item|pulse)$/u.test(url.pathname)
  // A team's risk is its managers' too, as the server's is (http.ts mayReadRisk).
  const teamRisk = /^\/api\/admin\/repositories\/risk(?:\/(?:stasis|lockfile))?$/u.test(url.pathname) && role === 'manage'
    && !url.searchParams.has('repo') && adminTeams().some(team => team.id === url.searchParams.get('team') && team.members.some(member => member.userId === 'fixture-user'))
  const adminOnly = !repositoryBrowser && !teamRisk && /^\/api\/admin\/(?:users|set-role|repositories|teams)(?:\/|$)/u.test(url.pathname)
  // The code viewer's reads are any team member's, as the server's are.
  if (role === 'none' || (!repositoryBrowser && !manages) || (adminOnly && role !== 'admin')) {
    sendJson(res, 403, { error: 'forbidden' }); return
  }
  if (handleAdminCatalog(url, method, res)) return
  if (await serveScheduleFixture(req, url, method, res)) return
  if (repositoryBrowser) { handleRepositoryBrowserFixture(url, method, res); return }
  if (url.pathname === '/api/admin/bundles/create') { await createBundleFixture(req, res, method); return }
  if (url.pathname === '/api/admin/repositories/connect-app' && method === 'POST') { await connectAppFixture(req, res); return }
  if (['/api/admin/reports/set-visible', '/api/admin/bundles/set-visible'].includes(url.pathname) && method === 'POST') {
    await setFixtureVisible(req, res, url.pathname.includes('/bundles/'))
    return
  }
  if (url.pathname === '/api/admin/reports/set-opening' && method === 'POST') { await setFixtureOpening(req, res); return }
  if (await serveTeamIconFixture(req, url, method, res)) return
  if (serveReportLocation(url, res) || serveRiskFixture(url, method, res) || serveRiskStasisFixture(url, method, res)) return
  if (url.pathname.startsWith('/api/admin/reports/')) {
    if (method !== 'GET') { send405(res); return }
    const id = decodeURIComponent(url.pathname.slice('/api/admin/reports/'.length))
    const report = reportById(id)
    if (report == null) { sendJson(res, 404, { error: 'not-found' }); return }
    sendText(res, 200, report.content)
    return
  }
  if (url.pathname.startsWith('/api/admin/bundles/')) {
    if (method !== 'GET') { send405(res); return }
    const id = decodeURIComponent(url.pathname.slice('/api/admin/bundles/'.length))
    const bundle = bundles.find((candidate) => candidate.id === id)
    if (bundle == null) { sendJson(res, 404, { error: 'not-found' }); return }
    const bytes = Buffer.from(`Managed fixture bundle: ${bundle.filename}\n`, 'utf8')
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${bundle.filename}"`,
      'cache-control': 'no-store',
      'content-length': String(bytes.byteLength),
    })
    res.end(bytes)
    return
  }
  const listing = ADMIN_LISTINGS.get(url.pathname)
  sendJson(res, 200, listing ? listing(url) : { ok: true })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendText(res, status, JSON.stringify(body), 'application/json; charset=utf-8')
}

function send405(res: ServerResponse): void {
  sendJson(res, 405, { error: 'method-not-allowed' })
}

// What a handler's failure answers, where it has not answered yet.
function failingWith(res: ServerResponse, status: number, error: string): () => void {
  return () => { if (!res.headersSent) sendJson(res, status, { error }) }
}

function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(text)),
  })
  res.end(text)
}

// A request's body's text, as much of it as `max` bytes: past them, answered
// 413 and null.
async function readBody(req: IncomingMessage, res: ServerResponse, max: number): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > max) { sendJson(res, 413, { error: 'too-large' }); return null }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString()
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let raw = ''
  for await (const chunk of req) raw += String(chunk)
  return JSON.parse(raw)
}

const triage = new Map<string, TriageEntryPatch | null>()
const comments: Omit<ManagedComment, 'authorName'>[] = [{
  id: 'fixture-comment-legacy', findingId: 'managed-fixture-1', body: 'An imported note without an author.',
  authorId: null, authorLogin: null, createdAt: null, updatedAt: null, version: 1,
}]
// A comment with its author by the name they show by now, as their profile
// has it.
const namedComment = (comment: typeof comments[number]): ManagedComment => ({ ...comment, authorName: comment.authorId === 'fixture-user' ? fixtureProfile().name : null })
// Whether `req` may change triage or comments: the fixture user's role one
// that triages, and the session's CSRF token sent.
const mayTriage = (req: IncomingMessage) => ['admin', 'manage', 'triage'].includes(role) && req.headers['x-csrf-token'] === 'fixture-csrf-token'

async function handleComments(req: IncomingMessage, res: ServerResponse, reportId: string, commentId: string | null): Promise<void> {
  const report = reportById(reportId)
  if (!report || !['admin', 'manage', 'triage', 'view'].includes(role)) { sendJson(res, 404, { error: 'no-report' }); return }
  const ids = new Set(findingIds(report))
  if (req.method === 'GET' && commentId == null) {
    sendJson(res, 200, { comments: comments.filter(comment => ids.has(comment.findingId)).map(namedComment) }); return
  }
  if (commentId == null ? req.method !== 'POST' : req.method !== 'PATCH' && req.method !== 'DELETE') { send405(res); return }
  if (!mayTriage(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
  const text = await readBody(req, res, MAX_TRIAGE_BODY_BYTES)
  if (text === null) return
  let raw: { body?: unknown; findingId?: string; version?: number }
  try { raw = JSON.parse(text) } catch { sendJson(res, 400, { error: 'bad-body' }); return }
  const body = parseCommentBody(raw?.body)
  if (!body && req.method !== 'DELETE') { sendJson(res, 400, { error: 'bad-comment' }); return }
  if (commentId == null) {
    if (!raw.findingId || !ids.has(raw.findingId)) { sendJson(res, 404, { error: 'no-finding' }); return }
    const at = Date.now()
    const comment = { id: randomUUID(), findingId: raw.findingId, body: body!, authorId: 'fixture-user', authorLogin: 'managed-preview', createdAt: at, updatedAt: at, version: 1 }
    comments.push(comment)
    sendJson(res, 201, { comment: namedComment(comment) }); return
  }
  const comment = comments.find(entry => entry.id === commentId && ids.has(entry.findingId))
  if (!comment) { sendJson(res, 404, { error: 'no-comment' }); return }
  const allowed = req.method === 'DELETE' ? canDeleteComment(comment, { id: 'fixture-user', role }) : comment.authorId === 'fixture-user'
  if (!allowed) { sendJson(res, 403, { error: 'not-comment-author' }); return }
  if (!Number.isSafeInteger(raw.version) || raw.version! < 1) { sendJson(res, 400, { error: 'bad-version' }); return }
  if (comment.version !== raw.version) { sendJson(res, 409, { error: 'comment-changed' }); return }
  if (req.method === 'DELETE') {
    comments.splice(comments.indexOf(comment), 1)
    res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); return
  }
  if (comment.body !== body) { comment.body = body!; comment.updatedAt = Date.now(); comment.version++ }
  sendJson(res, 200, { comment: namedComment(comment) })
}

async function handleTriage(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const fixture = reportById(id)
  if (!fixture) { sendJson(res, 404, { error: 'not-found' }); return }
  const ids = new Set(findingIds(fixture))
  if (req.method === 'GET') {
    sendJson(res, 200, { entries: Object.fromEntries([...triage].filter(([key]) => ids.has(key))) })
    return
  }
  if (req.method !== 'POST') { send405(res); return }
  if (!mayTriage(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
  let entries: unknown
  try {
    const text = await readBody(req, res, MAX_TRIAGE_BODY_BYTES)
    if (text === null) return
    entries = JSON.parse(text).entries
  } catch { sendJson(res, 400, { error: 'bad-body' }); return }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.keys(entries).length > MAX_TRIAGE_ENTRIES) {
    sendJson(res, 400, { error: 'bad-entries' }); return
  }
  const parsed = new Map<string, TriageEntryPatch | null>()
  for (const [key, value] of Object.entries(entries)) {
    if (!ids.has(key)) { sendJson(res, 404, { error: 'no-finding' }); return }
    const entry = parseTriageEntryPatch(value)
    if (value != null && typeof value === 'object' && Object.hasOwn(value, 'comment')) { sendJson(res, 400, { error: 'use-comments-endpoint' }); return }
    if (entry === 'invalid') { sendJson(res, 400, { error: 'bad-entry' }); return }
    parsed.set(key, entry)
  }
  for (const [key, value] of parsed) triage.set(key, value)
  sendJson(res, 200, { ok: true })
}

async function handleReportQuery(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const { ids } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) { sendJson(res, 400, { error: 'bad-ids' }); return }
  const selected = [...new Set(ids)].map(reportById)
  if (selected.some(report => !report)) { sendJson(res, 404, { error: 'no-report' }); return }
  sendJson(res, 200, { reports: selected.map(report => ({ id: report!.id, data: readManagedReport(report!.content, report!.filename).data, repo: reportRepo(report!) })) })
}

function serveTeamReports(url: URL, res: ServerResponse): boolean {
  const match = /^\/api\/teams\/([^/]+)\/(reports|trees|annotations)$/u.exec(url.pathname)
  if (!match) return false
  const team = currentTeams().find(entry => entry.id === match[1])
  if (!team) { sendJson(res, 404, { error: 'no-team' }); return true }
  const reportId = url.searchParams.get('reportId')
  if (reportId !== null && !team.reports.some(report => report.id === reportId)) { sendJson(res, 404, { error: 'no-report' }); return true }
  const hidden = team.reports.find(report => report.id === reportId && !report.visible)
  const selected = hidden ? [hidden] : team.reports.filter(report => report.visible)
  void sendTeamReports(url, res, match[2]!, reportId, selected).catch(failingWith(res, 500, 'fixture'))
  return true
}

// A fixture report as the managed server reads it: every finding with an ID
// (team-reports.ts buildTeamWorkspace).
async function readTeamReport(id: string) {
  const report = reportById(id)!
  const data = readManagedReport(report.content, report.filename).data as { tree?: Record<string, unknown> }
  await backfillFindingIds((reportEntries(data) ?? []).flat().filter((finding): finding is Record<string, unknown> => !!finding && typeof finding === 'object'))
  return { report, data }
}

async function sendTeamReports(url: URL, res: ServerResponse, route: string, reportId: string | null, selected: readonly { id: string }[]) {
  if (route === 'annotations') {
    const byReport = new Map(await Promise.all(selected.filter(report => reportId === null || report.id === reportId).map(async entry => {
      const { data } = await readTeamReport(entry.id)
      const ids = (reportEntries(data) ?? []).flat().map(finding => (finding as { id: string }).id).filter(id => typeof id === 'string')
      return [entry.id, ids] as const
    })))
    const ids = new Set([...byReport.values()].flat())
    sendJson(res, 200, { reports: Object.fromEntries(byReport), entries: Object.fromEntries([...triage].filter(([id]) => ids.has(id))), comments: comments.filter(comment => ids.has(comment.findingId)).map(namedComment) })
    return
  }
  // Trees apart, as the managed server sends them (team-reports.ts takeTree).
  const read = await Promise.all(selected.map(async entry => {
    const { report, data: { tree, ...data } } = await readTeamReport(entry.id)
    return { report, tree, data: tree ? { ...data, treeFiles: Object.keys(tree).length } : data }
  }))
  if (route === 'trees') { sendJson(res, 200, { trees: Object.fromEntries(read.filter(({ tree }) => tree).map(({ report, tree }) => [report.id, tree])) }); return }
  // The board's, without the findings' detail, as the managed server sends it.
  const whole: { id: string; filename: string; data: unknown; repo: ReturnType<typeof reportRepo>; confirmedDefault?: true; opensAsApp?: true }[] = read.map(({ report, data }) => ({
    id: report.id, filename: report.filename, data, repo: reportRepo(report),
    ...reportMetadata.find(entry => entry.id === report.id)?.confirmedDefault ? { confirmedDefault: true as const } : {} }))
  // Each that opens as an App view on its own, told beside it as the managed server tells it.
  const view = managedTeamView(Object.assign(whole.map(({ filename, data, confirmedDefault }) => ({ filename, data, confirmedDefault })), { links: [] }))
  view.opensAsApp.forEach((opens, index) => { if (opens) whole[index]!.opensAsApp = true })
  const lite = url.searchParams.get('lite') === '1' ? liteWorkspace(whole, [], view) : { reports: whole, folded: false, lens: null }
  // Its repeated values and field names sent once each, as the managed server sends them.
  const packed = packTeamReports(lite.reports)
  sendJson(res, 200, { reports: packed.reports, ...lite.folded ? { folded: lite.folded, lens: lite.lens } : {}, ...packed.values ? { values: packed.values } : {}, ...packed.keys ? { keys: packed.keys } : {} })
}

const fixtureFeeds = new Set<ServerResponse>()
const teamsEvent = () => `event: teams\ndata: ${JSON.stringify({ revision: teamCatalogRevision(currentTeams()) })}\n\n`

// Keep the fixture feed open and publish catalog changes after visibility edits.
function serveFixtureFeed(path: string, res: ServerResponse): boolean {
  if (!/^\/api\/teams(?:\/[^/]+)?\/feed$/u.test(path)) return false
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  fixtureFeeds.add(res)
  // Each connection first tells the catalog, as the managed server's does.
  res.write(teamsEvent())
  const heartbeat = setInterval(() => { res.write(': fixture\n\n') }, 20_000)
  heartbeat.unref()
  res.on('close', () => { clearInterval(heartbeat); fixtureFeeds.delete(res) })
  return true
}

// A GitHub App's or account's avatar (`/api/avatar/app-<id>`,
// `/api/avatar/user-<id>`), an agent's mark: GitHub's own, as the server
// serves it; whether `url` names one.
function appAvatarFixture(url: URL, method: string, res: ServerResponse): boolean {
  const [, kind, id] = (method === 'GET' ? /^\/api\/avatar\/(app|user)-(\d{1,12})$/u.exec(url.pathname) : null) ?? []
  if (!id) return false
  void (async () => {
    const avatar = await fetch(`https://avatars.githubusercontent.com/${kind === 'app' ? 'in' : 'u'}/${id}`).catch(() => null)
    if (!avatar?.ok) { sendJson(res, 404, { error: 'no-avatar' }); return }
    res.writeHead(200, { 'content-type': avatar.headers.get('content-type') ?? 'image/png', 'cache-control': 'no-store' })
    res.end(Buffer.from(await avatar.arrayBuffer()))
  })()
  return true
}

// The landing's counts (team-progress.ts) of the fixture's teams: their
// findings In progress and Fixed by the in-memory triage, each once in the
// total; and, as no GitHub is read, a few issues and pull requests a team.
function fixtureProgress() {
  const idsOf = (team: (typeof teamFixtures)[number]) => new Set(teamReportRefs(team).flatMap(ref => {
    const report = reportById(ref.id)
    return report ? findingIds(report) : []
  }))
  const progress = (ids: Set<string>, items: number) => {
    const states = [...ids].map(id => triage.get(id)?.triage)
    return { inprogress: states.filter(state => state === 'inprogress').length, fixed: states.filter(state => state === 'fixed').length,
      issues: { open: items, closed: 2 * items }, pulls: { open: items, merged: 3 * items } }
  }
  const teams = teamFixtures.map((team, index) => ({ id: team.id, ids: idsOf(team), items: index % 3 }))
  return { teams: Object.fromEntries(teams.map(team => [team.id, progress(team.ids, team.items)])),
    total: progress(new Set(teams.flatMap(team => [...team.ids])), teams.reduce((sum, team) => sum + team.items, 0)) }
}

// The reads answered by their path alone, GET only.
const READS = new Map<string, () => unknown>([
  ['/api/config', () => ({ mode: 'managed', managed: { loginPath: '/api/test/login', cookieName: 'managed_test_session' } })],
  // The fixture is intentionally always signed in. This keeps the preview
  // useful without pretending to implement an OAuth flow.
  ['/api/auth/session', () => ({ user: { id: 'fixture-user', login: 'managed-preview', name: fixtureProfile().name, role }, csrfToken: 'fixture-csrf-token' })],
  ['/api/teams', () => {
    const teams = currentTeams()
    return { teams: withToldLastCommits(teams), revision: teamCatalogRevision(teams) }
  }],
  ['/api/teams/progress', fixtureProgress],
])

function handle(req: IncomingMessage, res: ServerResponse): void {
  const method = req.method ?? 'GET', url = new URL(req.url ?? '/', `http://${host}`)

  const read = READS.get(url.pathname)
  if (read) {
    if (method === 'GET') sendJson(res, 200, read())
    else send405(res)
    return
  }
  if (url.pathname.startsWith('/api/auth/profile')) { void handleProfile(req, res, method, url.pathname).catch(() => sendJson(res, 400, { error: 'bad-request' })); return }
  if (serveFixtureFeed(url.pathname, res) || serveBundleDependencyReview(url.pathname, res) || serveBundleValidation(url.pathname, method, res) || serveTeamReports(url, res) || serveNpmFixture(req, url, method, res) || appAvatarFixture(url, method, res)
    || organizationAvatarFixture(url, method, res)) return
  if (url.pathname === '/api/reports/query') {
    if (method !== 'POST') { send405(res); return }
    void handleReportQuery(req, res).catch(failingWith(res, 400, 'bad-body'))
    return
  }
  if (url.pathname.startsWith('/api/reports/')) {
    const route = /^\/api\/reports\/([^/]+)\/comments(?:\/([^/]+))?$/u.exec(url.pathname)
    if (route) { void handleComments(req, res, route[1]!, route[2] ?? null).catch(failingWith(res, 500, 'comments-failed')); return }
    if (url.pathname.endsWith('/triage')) {
      const id = decodeURIComponent(url.pathname.slice('/api/reports/'.length, -'/triage'.length))
      void handleTriage(req, res, id).catch(failingWith(res, 500, 'triage-failed'))
      return
    }
    if (method !== 'GET') { send405(res); return }
    const id = decodeURIComponent(url.pathname.slice('/api/reports/'.length))
    const report = reportById(id)
    if (report == null) { sendJson(res, 404, { error: 'not-found' }); return }
    res.setHeader('vary', 'Accept')
    res.setHeader('x-content-type-options', 'nosniff')
    if (acceptsReportMetadata(req.headers.accept)) {
      sendJson(res, 200, { data: readManagedReport(report.content, report.filename).data, repo: reportRepo(report) })
    } else sendText(res, 200, report.content)
    return
  }
  if (url.pathname.startsWith('/api/avatar/')) {
    if (method !== 'GET') { send405(res); return }
    // A tiny same-origin SVG means the account menu can exercise its avatar
    // path without needing an image fixture or a CDN. Use the fixture user's
    // initials so the admin user list doesn't show four identical avatars.
    const { id, user } = fixtureAvatar(decodeURIComponent(url.pathname.slice('/api/avatar/'.length)), url.searchParams.has('own'))
    const initials = (user?.name ?? user?.login ?? '?')
      .split(/\s+/u).filter(Boolean).map((part) => part[0]).join('').slice(0, 2).toUpperCase()
    const palette = ['#4b83c4', '#b66d42', '#6d8f55', '#8a6db0']
    const color = palette[Math.max(0, users.findIndex((candidate) => candidate.id === id)) % palette.length]
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="${color}"/><text x="16" y="20.5" text-anchor="middle" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="11" font-weight="600" fill="white">${initials}</text></svg>`
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' })
    res.end(svg)
    return
  }
  if (url.pathname === '/api/test/login') {
    res.writeHead(204, { 'cache-control': 'no-store' })
    res.end()
    return
  }

  // Management pages can still be opened from the account menu in the
  // fixture. App connections only update the in-memory fixture repository.
  if (url.pathname.startsWith('/api/admin/')) { void handleAdmin(req, url, method, res).catch(() => sendJson(res, 400, { error: 'bad-request' })); return }
  if (url.pathname === '/api/auth/logout') { res.writeHead(204); res.end(); return }
  sendJson(res, 404, { error: 'not-found' })
}

export function start(): ReturnType<typeof createServer> {
  const server = createServer(handle)
  server.listen(port, host, () => {
    console.log(`managed UI test server listening on http://${host}:${port} (role=${role})`)
  })
  return server
}

if (import.meta.main) {
  const server = start(); const stop = () => server.close(() => process.exit(0))
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
}
