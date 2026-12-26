// `client/bundle-finding-index.js` — OPFS-wide finding index. Uses
// `client/storage.js` under the hood, which falls back to gzipped
// localStorage when OPFS is unavailable (= the Node test
// environment). That path doubles as a clean test substrate: we
// seed reports via `saveFile`, then exercise the index.
//
// Coverage:
//   - hash-keyed lookup (findingsForFileHash)
//   - package-keyed view (getPackagesIndex)
//   - reportsForFinding (cross-report attribution by dedupe key)
//   - reportsForFindingId (attribution from an id alone — what the
//     Links view has to work from)
//   - subscribeToBundleFindingIndex (notify on each report indexed)
//   - dedupe key fallback (id vs content-based)
//   - extractFindings shape variants (findings array, groups array,
//     mixed single + grouped entries)
//   - silent skip on non-JSON (markdown / CSV) files

import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { createLocalStorage } from './_local-storage.js'

if (globalThis.localStorage === undefined) {
  globalThis.localStorage = createLocalStorage()
}

const { deleteFile, saveFile } = await import('../client/storage.js')
const { saveRepoUrlFor } = await import('../client/state.ts')
const {
  ensureBundleFindingsIndexed,
  findingsForFileHash,
  getPackagesIndex,
  getRepositoriesIndex,
  reportsForFinding,
  reportsForFindingByPackage,
  reportsForFindingByRepo,
  findingTitleForId,
  reportsForFindingId,
  reportRowsForFindingIds,
  subscribeToBundleFindingIndex,
} = await import('../client/bundle-finding-index.js')
const { compareVersionsDesc, isPlaceholderNpmPackage, packageVersionOf } = await import('../client/bundle-finding-versions.js')

// Each test gets a unique report-name suffix so the in-memory storage
// cache (which doesn't get cleared between tests) doesn't bleed
// state. The index also tracks `indexed` (a module-level Set) — once
// a name is processed it skips re-indexing. Unique names per test
// avoid re-runs of identical content.
let nameCounter = 0
function uniqueName(stem) {
  nameCounter += 1
  return `${stem}-${Date.now()}-${nameCounter}.json`
}

async function seedReport(content) {
  const name = uniqueName('rpt')
  await saveFile(name, JSON.stringify(content))
  return name
}

describe('bundle-finding-index — hash-keyed lookup', () => {
  beforeEach(() => { /* in-memory state persists; test names are unique */ })

  it('joins findings across reports by fileHash', async () => {
    const hash = `H${Date.now()}-A`
    await seedReport({
      findings: [
        { id: 'f1', severity: 'high', file: 'src/a.js', fileHash: hash, description: 'first' },
      ],
    })
    await seedReport({
      findings: [
        { id: 'f2', severity: 'low', file: 'src/a.js', fileHash: hash, description: 'second' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const list = findingsForFileHash(hash)
    assert.equal(list.length, 2)
    const ids = list.map((f) => f.id).toSorted()
    assert.deepEqual(ids, ['f1', 'f2'])
  })

  it('dedupes findings with the same id across reports', async () => {
    const hash = `H${Date.now()}-DEDUPE`
    await seedReport({
      findings: [
        { id: 'shared', severity: 'high', file: 'x.js', fileHash: hash, description: 'first hit' },
      ],
    })
    await seedReport({
      findings: [
        { id: 'shared', severity: 'high', file: 'x.js', fileHash: hash, description: 'first hit' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const list = findingsForFileHash(hash)
    assert.equal(list.length, 1, 'duplicate id collapses to one bucket entry')
    assert.equal(list[0].description, 'first hit')
  })

  it('retains same-ID ignore scopes across hash/package/version indexes and pruning', async () => {
    for (const reverse of [false, true]) {
      const hash = uniqueName('scope-hash'), pkg = uniqueName('scope-package')
      const dep = { id: pkg, file: `node_modules/${pkg}/a.js`, fileHash: hash, isApp: false,
        package: { npm: { name: pkg, version: '1.2.3' } } }
      const app = { ...dep, isApp: true }
      const first = await seedReport({ findings: reverse ? [dep, app] : [app, dep] })
      const appReport = await seedReport({ findings: [app] })
      const depReport = await seedReport({ findings: [dep] })
      await ensureBundleFindingsIndexed()
      const scopes = findings => findings.map(f => f.isApp).toSorted()
      const assertScopes = expected => {
        assert.deepEqual(scopes(findingsForFileHash(hash)), expected)
        assert.deepEqual(scopes(getPackagesIndex().get(pkg).findings), expected)
        assert.deepEqual(scopes(getPackagesIndex().get(pkg).byVersion.get('1.2.3').findings), expected)
        assert.deepEqual(scopes(getPackagesIndex().get(pkg).files.get(dep.file)), expected)
      }
      assertScopes([false, true])
      for (const finding of findingsForFileHash(hash)) {
        const expected = [first, finding.isApp ? appReport : depReport].toSorted()
        assert.deepEqual(reportsForFinding(hash, finding).toSorted(), expected)
        assert.deepEqual(reportsForFindingByPackage(pkg, finding).toSorted(), expected)
      }
      await deleteFile(first)
      assertScopes([false, true])
      await deleteFile(appReport)
      assertScopes([false])
      await saveFile(depReport, JSON.stringify({ findings: [app] }))
      await ensureBundleFindingsIndexed()
      assertScopes([true])
      await deleteFile(depReport)
      assert.deepEqual(findingsForFileHash(hash), [])
      assert.equal(getPackagesIndex().has(pkg), false)
    }
  })

  it('keeps own-code and dependency scopes when report context classifies the same path differently', async () => {
    const hash = uniqueName('context-hash'), pkg = uniqueName('context-package'), repo = `org/${pkg}`
    const finding = { id: pkg, file: 'vendor/pkg/a.js', fileHash: hash, isApp: false,
      package: { npm: { name: pkg, version: '1.0.0' } }, repo: { github: repo } }
    const ownReport = await seedReport({ findings: [finding], tree: { 'node_modules/other/a.js': {} } })
    const depReport = await seedReport({ findings: [finding] })
    await ensureBundleFindingsIndexed()
    for (const findings of [findingsForFileHash(hash), getPackagesIndex().get(pkg).findings,
      getPackagesIndex().get(pkg).byVersion.get('1.0.0').findings, getRepositoriesIndex().get(repo).findings]) {
      assert.deepEqual(findings.map(f => f._depsDirectory).toSorted(), ['node_modules', 'vendor'])
    }
    for (const indexed of getRepositoriesIndex().get(repo).findings) {
      const expected = [indexed._depsDirectory === 'node_modules' ? ownReport : depReport]
      assert.deepEqual(reportsForFinding(hash, indexed), expected)
      assert.deepEqual(reportsForFindingByRepo(repo, indexed), expected)
    }
    await deleteFile(ownReport)
    assert.deepEqual(getRepositoriesIndex().get(repo).findings.map(f => f._depsDirectory), ['vendor'])
    await deleteFile(depReport)
    assert.equal(getRepositoriesIndex().has(repo), false)
    assert.equal(getPackagesIndex().has(pkg), false)
    assert.deepEqual(findingsForFileHash(hash), [])
  })

  it('falls back to a content-based dedupe key when findings have no id', async () => {
    const hash = `H${Date.now()}-NOID`
    // Two id-less findings with identical (severity, description, file, line, fileHash).
    await seedReport({
      findings: [
        { severity: 'high', file: 'a.js', line: 1, fileHash: hash, description: 'same' },
      ],
    })
    await seedReport({
      findings: [
        { severity: 'high', file: 'a.js', line: 1, fileHash: hash, description: 'same' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const list = findingsForFileHash(hash)
    assert.equal(list.length, 1, 'content-key dedupe collapses identical id-less findings')
  })

  it('returns an empty list for unknown hashes', () => {
    assert.deepEqual(findingsForFileHash('never-indexed'), [])
  })
})

describe('bundle-finding-index — reportsForFinding (cross-report attribution)', () => {
  it('returns every report name that contributed a given finding', async () => {
    const hash = `H${Date.now()}-MULTIREP`
    const r1 = await seedReport({
      findings: [
        { id: 'multi', severity: 'high', file: 'x.js', fileHash: hash, description: 'd' },
      ],
    })
    const r2 = await seedReport({
      findings: [
        { id: 'multi', severity: 'high', file: 'x.js', fileHash: hash, description: 'd' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const finding = findingsForFileHash(hash).find((f) => f.id === 'multi')
    const reports = reportsForFinding(hash, finding)
    assert.deepEqual(reports.toSorted(), [r1, r2].toSorted())
  })

  it('returns an empty array for an unknown hash', () => {
    assert.deepEqual(reportsForFinding('never-indexed', { id: 'whatever' }), [])
  })
})

// Attribution by ID ALONE — what the Links view asks, because a links
// file names findings and describes none of them: no hash, no path, no
// package to look anything up under. So this index has to answer for
// findings the three above can't file at all.
describe('bundle-finding-index — reportsForFindingId (attribution from an id alone)', () => {
  it('returns every report carrying the id, with nothing else to go on', async () => {
    const id = `id-attr-${Date.now()}`
    // Neither finding carries a fileHash or a path under a package —
    // the shape a markdown-parsed report produces, and the shape the
    // hash / package / repo indexes have nothing to file.
    const r1 = await seedReport({ findings: [{ id, severity: 'high', description: 'd' }] })
    const r2 = await seedReport({ findings: [{ id, severity: 'high', description: 'd' }] })
    await ensureBundleFindingsIndexed()
    assert.deepEqual(reportsForFindingId(id).toSorted(), [r1, r2].toSorted())
  })

  // "Not in any of your reports" is a real answer this view prints, so
  // a deleted report must stop being named — and the id itself must
  // stop being known once its last holder is gone.
  it('drops a report on delete, and the id with its last holder', async () => {
    const id = `id-attr-del-${Date.now()}`
    const r1 = await seedReport({ findings: [{ id, severity: 'low', description: 'd' }] })
    const r2 = await seedReport({ findings: [{ id, severity: 'low', description: 'd' }] })
    await ensureBundleFindingsIndexed()
    await deleteFile(r1)
    assert.deepEqual(reportsForFindingId(id), [r2])
    await deleteFile(r2)
    assert.deepEqual(reportsForFindingId(id), [])
  })

  it('returns an empty array for an id nothing indexed', () => {
    assert.deepEqual(reportsForFindingId('never-indexed-id'), [])
  })
})

describe('bundle-finding-index — original report rows', () => {
  it('preserves overlaps, single findings, and complete row membership', async () => {
    const prefix = `rows-${Date.now()}`
    const f = (id) => ({ id: `${prefix}-${id}`, title: `Finding ${id}`, source: null, revalidate: '', isApp: false, isSecurity: false })
    const first = await seedReport({ findings: [[f('A'), f('B')], [f('A'), f('C')], f('D')] })
    const second = await seedReport({ groups: [[f('A'), f('B')]] })
    await ensureBundleFindingsIndexed()
    const rows = reportRowsForFindingIds([`${prefix}-A`, `${prefix}-B`, `${prefix}-D`])
    assert.deepEqual(rows.filter((r) => r.report === first), [
      { report: first, index: 0, members: [f('A'), f('B')] },
      { report: first, index: 1, members: [f('A'), f('C')] },
      { report: first, index: 2, members: [f('D')] },
    ])
    assert.deepEqual(rows.filter((r) => r.report === second), [{ report: second, index: 0, members: [f('A'), f('B')] }])
    assert.deepEqual(reportRowsForFindingIds(['never-indexed-row-id']), [])
  })

  it('replaces memberships on overwrite and removes them on delete', async () => {
    const id = `row-overwrite-${Date.now()}`
    const name = await seedReport({ findings: [[{ id, title: 'Original' }, { id: id + '-old' }]] })
    await ensureBundleFindingsIndexed()
    assert.equal(reportRowsForFindingIds([id])[0].members.length, 2)
    await saveFile(name, JSON.stringify({ groups: [[{ id, title: 'Updated' }, { id: id + '-new' }]] }))
    await ensureBundleFindingsIndexed()
    assert.deepEqual(reportRowsForFindingIds([id])[0].members, [
      { id, title: 'Updated', source: null, revalidate: '', isApp: false, isSecurity: false },
      { id: id + '-new', title: '', source: null, revalidate: '', isApp: false, isSecurity: false },
    ])
    assert.deepEqual(reportRowsForFindingIds([id + '-old']), [])
    await deleteFile(name)
    assert.deepEqual(reportRowsForFindingIds([id, id + '-new']), [])
  })

  it('uses derived IDs in grouped findings, matching the report viewer', async () => {
    const { loadFindings } = await import('@preventive/report')
    const data = { groups: [[{ description: 'Grouped without ID A' }, { description: 'Grouped without ID B' }]] }
    const name = await seedReport(data)
    const { findings } = await loadFindings(JSON.stringify(data))
    await ensureBundleFindingsIndexed()
    assert.deepEqual(reportRowsForFindingIds([findings[0].id]).filter((r) => r.report === name), [{
      report: name, index: 0,
      members: findings.map((f) => ({ id: f.id, title: f.description, source: null, revalidate: '', isApp: false, isSecurity: false })),
    }])
  })

  it('retains per-finding source and the revalidation stamp with report source fallback', async () => {
    const id = `row-metadata-${Date.now()}`
    const name = await seedReport({
      source: 'codex-security',
      groups: [[
        { id, title: 'From Codex' },
        { id: id + '-native', source: 'deepview', revalidate: 'revalidation' },
        { id: id + '-claude', source: 'claude-security', revalidate: 'confirmed' },
        // The field is an enumeration, read as the data spells it —
        // a value that drifted is no stamp (@preventive/report/src/finding.js
        // revalidateKindOf), not a stamp to be folded back here.
        { id: id + '-drifted', source: 'claude-security', revalidate: ' CONFIRMED ' },
      ]],
    })
    await ensureBundleFindingsIndexed()
    assert.deepEqual(reportRowsForFindingIds([id]), [{
      report: name, index: 0, members: [
        // App-layer by the report's marker, which this finding carries none of its own.
        { id, title: 'From Codex', source: 'codex-security', revalidate: '', isApp: true, isSecurity: false },
        // DeepView's own, and `deepview` is no producer marker — but this row IS the pass.
        { id: id + '-native', title: '', source: 'deepview', revalidate: 'revalidation', isApp: true, isSecurity: false },
        { id: id + '-claude', title: '', source: 'claude-security', revalidate: 'confirmed', isApp: true, isSecurity: false },
        { id: id + '-drifted', title: '', source: 'claude-security', revalidate: '', isApp: true, isSecurity: false },
      ],
    }])
  })
})

// The Links view prints each linked finding's heading, and takes it
// from here. A heading has to be one some report ON THIS DEVICE
// actually wrote — an explicit `title` is not part of what the id is
// derived from, so two reports carrying the same id can word it
// differently, and one pinned to the id would outlive the report that
// supplied it.
describe('bundle-finding-index — findingTitleForId', () => {
  it('names the finding', async () => {
    const id = `id-title-${Date.now()}`
    await seedReport({ findings: [{ id, severity: 'high', title: 'Command injection', description: 'd' }] })
    await ensureBundleFindingsIndexed()
    assert.equal(findingTitleForId(id), 'Command injection')
  })

  it('falls back to the description first line, as every other surface does', async () => {
    const id = `id-title-desc-${Date.now()}`
    await seedReport({ findings: [{ id, severity: 'low', description: 'A leading line.\n\nAnd a body.' }] })
    await ensureBundleFindingsIndexed()
    assert.equal(findingTitleForId(id), 'A leading line.')
  })

  it('drops a report\'s wording with that report, and keeps a surviving one\'s', async () => {
    const id = `id-title-del-${Date.now()}`
    const r1 = await seedReport({ findings: [{ id, severity: 'high', title: 'First wording', description: 'd' }] })
    await seedReport({ findings: [{ id, severity: 'high', title: 'Second wording', description: 'd' }] })
    await ensureBundleFindingsIndexed()
    assert.equal(findingTitleForId(id), 'First wording')
    await deleteFile(r1)
    assert.equal(
      findingTitleForId(id), 'Second wording',
      'the heading has to be one a report still here wrote',
    )
  })

  it('is empty for an id no report carries', () => {
    assert.equal(findingTitleForId('never-indexed-title-id'), '')
  })
})

// Hash-free attribution paths used by the Packages and Repositories
// Issues views — markdown-parsed findings (Codex / Claude Security)
// don't carry `fileHash`, so `reportsForFinding` returns nothing. The
// per-package / per-repo buckets carry their own `_keyReports` map
// (mirror of byHash's `reports`); these two helpers walk that map.
//
// Regression for the round-12 audit H1+H2: an earlier shape read
// `bucket.keyReports` instead of the actual underscore-prefixed
// `_keyReports`, throwing `TypeError: Cannot read properties of
// undefined (reading 'get')` on the first non-empty lookup.
describe('bundle-finding-index — reportsForFindingByPackage', () => {
  it('returns every report name that contributed a finding to a package', async () => {
    const tag = `pkg-attr-${Date.now()}`
    const r1 = await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/a.js`, description: 'shared' },
      ],
    })
    const r2 = await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/a.js`, description: 'shared' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const finding = getPackagesIndex().get(tag).findings.find((f) => f.id === `${tag}-f1`)
    const reports = reportsForFindingByPackage(tag, finding)
    assert.deepEqual(reports.toSorted(), [r1, r2].toSorted())
  })

  it('returns an empty array for an unknown package', () => {
    assert.deepEqual(reportsForFindingByPackage('never-indexed', { id: 'x' }), [])
  })

  it('returns an empty array when the finding has no matching dedupe key', async () => {
    const tag = `pkg-empty-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-real`, severity: 'high', file: `node_modules/${tag}/a.js`, description: 'd' },
      ],
    })
    await ensureBundleFindingsIndexed()
    // The package exists but the finding shape doesn't match anything we indexed.
    assert.deepEqual(reportsForFindingByPackage(tag, { id: `${tag}-fictional`, file: 'nope.js' }), [])
  })
})

describe('bundle-finding-index — reportsForFindingByRepo', () => {
  it('returns every report name that contributed an own-source finding to a repo', async () => {
    const tag = `repo-attr-${Date.now()}`
    const repo = `acme/${tag}`
    const r1 = await seedReport({
      findings: [
        // own source (no node_modules / dependencies prefix), repo
        // signal via `repo.github`.
        { id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'shared', repo: { github: repo } },
      ],
    })
    const r2 = await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'shared', repo: { github: repo } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const finding = getRepositoriesIndex().get(repo).findings.find((f) => f.id === `${tag}-f1`)
    const reports = reportsForFindingByRepo(repo, finding)
    assert.deepEqual(reports.toSorted(), [r1, r2].toSorted())
  })

  it('returns an empty array for an unknown repo', () => {
    assert.deepEqual(reportsForFindingByRepo('never-indexed', { id: 'x' }), [])
  })
})

// A report-level `"repo": { "github": "owner/name" }` names the
// repository the run covered. The index treats it as the per-report
// repo signal — ahead of the URL the user typed into the header chip,
// matching the header's own precedence — so own-source findings that
// carry no `repo.github` of their own still bucket under it.
describe('bundle-finding-index — report-level repo declaration', () => {
  it('buckets own-source findings under the declared repo', async () => {
    const tag = `repo-decl-${Date.now()}`
    const repo = `acme/${tag}`
    const name = await seedReport({
      repo: { github: `https://github.com/${repo}` },
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'own source' },
        // Deps findings stay Packages-only — a project-level repo says
        // nothing about a dependency's upstream.
        { id: `${tag}-f2`, severity: 'low', file: `node_modules/${tag}/i.js`, description: 'dep' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getRepositoriesIndex().get(repo)
    assert.ok(bucket, 'declared repo indexed from the URL form, normalised to the slug')
    assert.deepEqual(bucket.findings.map((f) => f.id), [`${tag}-f1`], 'deps finding not bucketed')
    assert.deepEqual(reportsForFindingByRepo(repo, bucket.findings[0]), [name])
  })

  it('outranks the typed repo URL for the same report', async () => {
    const tag = `repo-decl-wins-${Date.now()}`
    const declared = `acme/${tag}`
    const name = uniqueName('rpt')
    saveRepoUrlFor(name, `https://github.com/typed/${tag}`)
    await saveFile(name, JSON.stringify({
      repo: { github: declared },
      findings: [{ id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'own source' }],
    }))
    await ensureBundleFindingsIndexed()
    assert.ok(getRepositoriesIndex().get(declared), 'declared repo bucketed')
    assert.equal(getRepositoriesIndex().get(`https://github.com/typed/${tag}`), undefined, 'typed URL unused')
  })

  it('falls back to the typed URL when the declaration is unusable', async () => {
    const tag = `repo-decl-bad-${Date.now()}`
    const typed = `https://github.com/typed/${tag}`
    const name = uniqueName('rpt')
    saveRepoUrlFor(name, typed)
    await saveFile(name, JSON.stringify({
      repo: { github: 'not-a-slug' },
      findings: [{ id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'own source' }],
    }))
    await ensureBundleFindingsIndexed()
    assert.ok(getRepositoriesIndex().get(typed), 'typed URL still bucketed')
  })
})

describe('bundle-finding-index — package-keyed view', () => {
  it('aggregates findings by package extracted from file path', async () => {
    const tag = `pkg-${Date.now()}`
    await seedReport({
      findings: [
        // node_modules/<pkg>/...
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/lib/a.js`, description: 'A' },
        // dependencies/<pkg>/... — same pkg name resolves identical
        { id: `${tag}-f2`, severity: 'low', file: `dependencies/${tag}/sub/b.js`, description: 'B' },
        // own source — not in any package
        { id: `${tag}-f3`, severity: 'medium', file: 'src/main.js', description: 'C' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const idx = getPackagesIndex()
    const bucket = idx.get(tag)
    assert.ok(bucket, `package "${tag}" indexed`)
    assert.equal(bucket.findings.length, 2, 'own source skipped')
    const ids = bucket.findings.map((f) => f.id).toSorted()
    assert.deepEqual(ids, [`${tag}-f1`, `${tag}-f2`])
  })

  it('walks past .pnpm shim segments to the real package name', async () => {
    const tag = `pnpm-${Date.now()}`
    await seedReport({
      findings: [
        {
          id: `${tag}-f1`,
          severity: 'high',
          // pnpm layout: .pnpm/<name>@<ver>/node_modules/<name>/lib
          file: `node_modules/.pnpm/${tag}@1.0.0/node_modules/${tag}/lib/x.js`,
          description: 'pnpm-shim',
        },
      ],
    })
    await ensureBundleFindingsIndexed()
    const idx = getPackagesIndex()
    assert.ok(idx.get(tag), `real package name (not .pnpm) wins for ${tag}`)
    assert.equal(idx.get('.pnpm'), undefined, '.pnpm itself never surfaces as a package')
  })

  it('files a nested install under its own package, with no version of the outer one', async () => {
    const tag = `nested-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}-outer/node_modules/${tag}/src/node.js`, description: 'npm', repo: { github: `acme/${tag}` } },
        { id: `${tag}-f2`, severity: 'high', file: `node_modules/.pnpm/${tag}-outer@9.0.0/node_modules/${tag}-outer/node_modules/${tag}/a.js`, description: 'bundled in a pnpm install' },
        { id: `${tag}-f3`, severity: 'high', file: `node_modules/${tag}-ships/lib/dependencies/Import.js`, description: 'own folder' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const idx = getPackagesIndex()
    assert.equal(idx.has(`${tag}-outer`), false)
    assert.deepEqual([...idx.get(tag).repos], [`acme/${tag}`])
    assert.deepEqual([...idx.get(tag).byVersion.keys()], [null])
    assert.equal(idx.get(`${tag}-ships`).findings.length, 1, 'a dependencies/ folder a package ships is its own')
    assert.equal(idx.has('Import.js'), false)
  })

  it('captures @scope/name packages whole', async () => {
    const tag = `scoped${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/@chalker/${tag}/index.js`, description: 'd' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const idx = getPackagesIndex()
    assert.ok(idx.get(`@chalker/${tag}`), 'scoped package name preserved')
  })

  it('groups files within a package and tracks contributing reports', async () => {
    const tag = `multi-file-${Date.now()}`
    const r1 = await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/a.js`, description: 'd1' },
        { id: `${tag}-f2`, severity: 'high', file: `node_modules/${tag}/b.js`, description: 'd2' },
      ],
    })
    const r2 = await seedReport({
      findings: [
        { id: `${tag}-f3`, severity: 'low', file: `node_modules/${tag}/a.js`, description: 'd3' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.equal(bucket.files.size, 2, 'two distinct files in this package')
    assert.equal(bucket.files.get(`node_modules/${tag}/a.js`).length, 2)
    assert.equal(bucket.files.get(`node_modules/${tag}/b.js`).length, 1)
    assert.deepEqual([...bucket.reports].toSorted(), [r1, r2].toSorted())
  })
})

describe('bundle-finding-index — per-version sub-buckets', () => {
  it('splits a package by version pulled from .pnpm path segments', async () => {
    const tag = `versioned-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-v1-a`, severity: 'high', file: `node_modules/.pnpm/${tag}@1.0.0/node_modules/${tag}/a.js`, description: 'v1a' },
        { id: `${tag}-v1-b`, severity: 'high', file: `node_modules/.pnpm/${tag}@1.0.0/node_modules/${tag}/b.js`, description: 'v1b' },
        { id: `${tag}-v2-a`, severity: 'low', file: `node_modules/.pnpm/${tag}@2.0.0/node_modules/${tag}/a.js`, description: 'v2a' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket.byVersion instanceof Map, 'byVersion present')
    assert.equal(bucket.byVersion.size, 2, 'two version slots')
    assert.equal(bucket.byVersion.get('1.0.0').findings.length, 2, 'v1 has both findings')
    assert.equal(bucket.byVersion.get('2.0.0').findings.length, 1, 'v2 has one finding')
  })

  it('strips pnpm peer-dep suffix from the encoded segment', async () => {
    const tag = `peer-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f`, severity: 'high', file: `node_modules/.pnpm/${tag}@1.2.3_react@18.0.0/node_modules/${tag}/x.js`, description: 'p' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket.byVersion.get('1.2.3'), 'bare version, no peer-dep tail')
  })

  it('reads the version past an underscore in the package name itself', () => {
    const versionAt = (dir, name) => packageVersionOf({ file: `node_modules/.pnpm/${dir}/node_modules/${name}/index.js` })
    assert.equal(versionAt('string_decoder@1.3.0', 'string_decoder'), '1.3.0')
    assert.equal(versionAt('@types+babel__core@7.20.5', '@types/babel__core'), '7.20.5')
    assert.equal(versionAt('string_decoder@1.3.0_react@18.0.0', 'string_decoder'), '1.3.0')
    assert.equal(versionAt('@scope+a_b@1.0.0_@babel+core@7.0.0', '@scope/a_b'), '1.0.0')
    assert.equal(versionAt('unversioned', 'unversioned'), null)
  })

  it('extracts the version for @scope/name packages encoded with `+`', async () => {
    const tag = `scoped${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f`, severity: 'high', file: `node_modules/.pnpm/@chalker+${tag}@5.6.7/node_modules/@chalker/${tag}/x.js`, description: 's' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(`@chalker/${tag}`)
    assert.ok(bucket, 'scoped package bucketed')
    assert.ok(bucket.byVersion.get('5.6.7'), 'scoped version extracted')
  })

  it('files outside a .pnpm shim land in the null version slot', async () => {
    const tag = `plain-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/lib/a.js`, description: 'plain' },
        { id: `${tag}-f2`, severity: 'high', file: `node_modules/.pnpm/${tag}@9.9.9/node_modules/${tag}/lib/b.js`, description: 'pnpm' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket.byVersion.get(null), 'null slot for plain node_modules path')
    assert.ok(bucket.byVersion.get('9.9.9'), 'known version slot for pnpm path')
    assert.equal(bucket.findings.length, 2, 'aggregate still carries both')
  })
})

// Report findings can carry `package: { npm: { name, version? } }`
// when the analyzer has identified the upstream package directly
// (no path-guessing). The index prefers that signal over the file-
// path extraction; the path remains the fallback (so reports that
// don't stamp `package.npm` still bucket correctly).
describe('bundle-finding-index — analyzer-stamped package.npm overrides path extraction', () => {
  it('uses package.npm.name to bucket a finding under a path-disagreeing package', async () => {
    const tag = `stamped-${Date.now()}`
    await seedReport({
      findings: [
        // file path would bucket under `src/foo.js` (own source) but
        // the analyzer stamped the real upstream — the stamped name wins.
        { id: `${tag}-f1`, severity: 'high', file: 'src/foo.js', description: 'stamped', package: { npm: { name: tag } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket, 'package bucketed under stamped name, not path extraction')
    assert.equal(bucket.findings.length, 1)
  })

  it('uses package.npm.version for the per-version slot on plain node_modules paths', async () => {
    const tag = `stamped-ver-${Date.now()}`
    await seedReport({
      findings: [
        // path has no .pnpm shim → path extraction would land in
        // the null slot. The stamped version overrides that.
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', package: { npm: { name: tag, version: '3.2.1' } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket.byVersion.get('3.2.1'), 'stamped version slot present')
    assert.equal(bucket.byVersion.get(null), undefined, 'null slot skipped when version stamped')
  })

  it('prefers stamped name over the file-path package when they disagree', async () => {
    const tag = `stamped-mismatch-${Date.now()}`
    const wrongFromPath = `other-${tag}`
    await seedReport({
      findings: [
        // Path says `wrongFromPath`, stamp says `tag` — stamp wins.
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${wrongFromPath}/x.js`, description: 'd', package: { npm: { name: tag } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(getPackagesIndex().get(tag), 'stamped name wins')
    assert.equal(getPackagesIndex().get(wrongFromPath), undefined, 'path-derived name is not used when stamp is present')
  })

  it('falls back to the file-path package when the stamp is absent or empty', async () => {
    const tag = `unstamped-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'no-stamp' },
        // empty stamp doesn't count — falls back to path extraction.
        { id: `${tag}-f2`, severity: 'high', file: `node_modules/${tag}/y.js`, description: 'empty-stamp', package: { npm: { name: '' } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket, 'unstamped + empty-stamped findings still land under the path-extracted package')
    assert.equal(bucket.findings.length, 2)
  })

  it('splits the package into stamped + null slots when reports disagree on version source', async () => {
    // One report stamps `version: '2.0.0'` against a plain
    // `node_modules/<pkg>/` path; another report leaves the same
    // package unstamped on the same plain path (so path extraction
    // returns null). The two findings land in DIFFERENT version
    // slots — the Packages view renders them as two rows. This is a
    // known trade-off (the stamp + path-null combination can't be
    // reconciled without inventing a merge rule); documenting it as
    // a regression guard.
    const tag = `mixed-stamp-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-stamped`, severity: 'high', file: `node_modules/${tag}/a.js`, description: 'd', package: { npm: { name: tag, version: '2.0.0' } } },
      ],
    })
    await seedReport({
      findings: [
        { id: `${tag}-bare`, severity: 'high', file: `node_modules/${tag}/b.js`, description: 'd' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket.byVersion.get('2.0.0'), 'stamped slot present')
    assert.ok(bucket.byVersion.get(null), 'unstamped path lands in the null slot')
    assert.equal(bucket.byVersion.size, 2, 'two distinct version slots')
  })

  it('surfaces stamped own-source findings in BOTH packages and repositories', async () => {
    // Analyzers routinely stamp the user's own project name on
    // own-source findings (so the project surfaces as a row in
    // Packages). That stamp must NOT exclude the finding from the
    // Repositories view — path is the structural classifier, stamp
    // is just metadata refinement.
    const tag = `stamp-both-${Date.now()}`
    await seedReport({
      findings: [
        // own-source file path + package stamp + a repo signal.
        { id: `${tag}-f1`, severity: 'high', file: 'src/own.js', description: 'd', package: { npm: { name: tag } }, repo: { github: `acme/${tag}` } },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(getPackagesIndex().get(tag), 'finding lands in packages via stamp')
    assert.ok(getRepositoriesIndex().get(`acme/${tag}`), 'finding ALSO lands in repositories via its repo signal')
  })

  it('keeps deps-path findings out of the repository index even when stamped + repo-signalled', async () => {
    // Findings whose FILE PATH lives under `node_modules/` /
    // `dependencies/` are unambiguously third-party; they belong in
    // Packages only. The stamp / repo signal doesn't override the
    // path-based classification.
    const tag = `deps-only-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/lib/x.js`, description: 'd', package: { npm: { name: tag } }, repo: { github: `acme/${tag}` } },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(getPackagesIndex().get(tag), 'deps finding lands in packages')
    assert.equal(getRepositoriesIndex().get(`acme/${tag}`), undefined, 'deps path keeps the finding out of repositories')
  })

  it('does not mis-classify own-source paths that contain a deps-look-alike substring', async () => {
    // `fileIsInDepsPath` requires a path-segment boundary before
    // `node_modules`/`dependencies`. A folder NAMED something like
    // `node_modules-lookalike` mid-path is own source and should
    // land in Repositories. Guards against any future regex
    // simplification that drops the leading `(?:^|\/)` anchor.
    const tag = `lookalike-${Date.now()}`
    const repo = `acme/${tag}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `src/node_modules-lookalike/${tag}/x.js`, description: 'd', repo: { github: repo } },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(getRepositoriesIndex().get(repo), 'look-alike folder name does not get classified as deps')
  })
})

// The analyzer stamps `package.npm = { name: 'solidity-bundle', version:
// '0.0.0' }` as a placeholder when it can't determine the real upstream
// package. `solidity-bundle` is the sentinel name (the `0.0.0` version is
// its default, but an absent / empty version under that name counts too).
// It must not surface as a real npm package in either the Packages view
// (this index) or the finding card's npm chip (`isPlaceholderNpmPackage`,
// shared with `ui/view/render-finding.js`).
describe('bundle-finding-index — solidity-bundle@0.0.0 placeholder is not a real package', () => {
  it('drops an own-source finding carrying only the placeholder stamp', async () => {
    // Placeholder stamp + own-source path → packageOf has no real
    // signal to fall back on, so the finding never enters the Packages
    // view. Asserted by id across every bucket so the check is immune
    // to a `solidity-bundle` bucket another test may have seeded.
    const tag = `placeholder-own-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `contracts/${tag}.sol`, description: 'd', package: { npm: { name: 'solidity-bundle', version: '0.0.0' } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    for (const [, bucket] of getPackagesIndex()) {
      assert.ok(!bucket.findings.some((f) => f.id === `${tag}-f1`), 'placeholder own-source finding is not bucketed under any package')
    }
  })

  it('falls back to the file-path package (not solidity-bundle) when the placeholder stamp rides a node_modules path', async () => {
    // Placeholder stamp is ignored, so both the name AND the version
    // come from the path: the real package, version `null` (plain
    // node_modules path, no pnpm shim) — never `0.0.0`.
    const tag = `placeholder-path-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', package: { npm: { name: 'solidity-bundle', version: '0.0.0' } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const real = getPackagesIndex().get(tag)
    assert.ok(real, 'finding buckets under the path-derived package, not the placeholder')
    assert.ok(real.findings.some((f) => f.id === `${tag}-f1`))
    assert.equal(real.byVersion.get('0.0.0'), undefined, 'placeholder version is not used as a version slot')
    assert.ok(real.byVersion.get(null), 'version falls back to the path-derived (null) slot')
  })

  it('still surfaces a genuine package named solidity-bundle at a real version', async () => {
    // Guard against over-matching: the sentinel is `solidity-bundle` at
    // its `0.0.0`/absent default — a real `solidity-bundle` release at a
    // concrete version keeps its row. Asserted by the specific finding id
    // (not just bucket existence) so the check is meaningful regardless of
    // what else seeded the shared `solidity-bundle` bucket.
    const id = `real-solidity-bundle-${Date.now()}`
    await seedReport({
      findings: [
        { id, severity: 'high', file: 'src/own.js', description: 'd', package: { npm: { name: 'solidity-bundle', version: '1.2.3' } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const slot = getPackagesIndex().get('solidity-bundle')?.byVersion.get('1.2.3')
    assert.ok(slot, 'a real solidity-bundle@1.2.3 surfaces under its real version slot')
    assert.ok(slot.findings.some((f) => f.id === id), 'this finding is the one in the slot')
  })

  it('drops an own-source finding stamped with the placeholder name but no version', async () => {
    // `package.npm.version` is optional, so the can't-determine sentinel
    // can arrive as a bare `{ name: 'solidity-bundle' }`. That must be
    // suppressed too — otherwise a versionless placeholder leaks back as
    // a `solidity-bundle` row. Asserted by id across every bucket.
    const tag = `placeholder-nover-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `contracts/${tag}.sol`, description: 'd', package: { npm: { name: 'solidity-bundle' } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    for (const [, bucket] of getPackagesIndex()) {
      assert.ok(!bucket.findings.some((f) => f.id === `${tag}-f1`), 'versionless placeholder finding is not bucketed under any package')
    }
  })

  it('still surfaces a real package that happens to be pinned at 0.0.0 under a different name', async () => {
    // Guard against over-matching on version alone — `0.0.0` is a
    // legitimate (unpublished / local) version for a real package name.
    // Own-source path so the bucket name can ONLY come from the honored
    // stamp (not from path extraction).
    const tag = `local-pkg-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `src/${tag}.js`, description: 'd', package: { npm: { name: tag, version: '0.0.0' } } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket, 'a real package pinned at 0.0.0 still surfaces via its stamp')
    assert.ok(bucket.byVersion.get('0.0.0'), 'its 0.0.0 slot is kept')
  })

  it('isPlaceholderNpmPackage matches the sentinel name at its 0.0.0 / absent / empty version', () => {
    assert.equal(isPlaceholderNpmPackage({ name: 'solidity-bundle', version: '0.0.0' }), true)
    assert.equal(isPlaceholderNpmPackage({ name: 'solidity-bundle' }), true, 'absent version under the sentinel name is the placeholder')
    assert.equal(isPlaceholderNpmPackage({ name: 'solidity-bundle', version: '' }), true, 'empty version under the sentinel name is the placeholder')
    assert.equal(isPlaceholderNpmPackage({ name: 'solidity-bundle', version: '1.0.0' }), false, 'a real version keeps a genuine solidity-bundle release')
    assert.equal(isPlaceholderNpmPackage({ name: 'other-pkg', version: '0.0.0' }), false, 'a different name is not the placeholder')
    assert.equal(isPlaceholderNpmPackage({ name: 'other-pkg' }), false, 'a different name without a version is not the placeholder')
    assert.equal(isPlaceholderNpmPackage(undefined), false)
    assert.equal(isPlaceholderNpmPackage(null), false)
  })

  it('packageVersionOf ignores the placeholder stamp', () => {
    // Placeholder stamp + own-source path → no version signal at all.
    assert.equal(packageVersionOf({ package: { npm: { name: 'solidity-bundle', version: '0.0.0' } }, file: 'contracts/Foo.sol' }), null)
    // A real stamp still comes through.
    assert.equal(packageVersionOf({ package: { npm: { name: 'foo', version: '0.0.0' } }, file: 'src/x.js' }), '0.0.0')
  })
})

describe('bundle-finding-index — version comparator', () => {
  // `compareVersionsDesc` runs in descending order, so a negative
  // result means the first argument is the "newer" (sorts earlier).
  const newer = (a, b) => assert.ok(compareVersionsDesc(a, b) < 0, `${a} ranks above ${b}`)
  const equal = (a, b) => assert.equal(compareVersionsDesc(a, b), 0, `${a} equals ${b}`)

  it('ranks higher major / minor / patch first', () => {
    newer('2.0.0', '1.0.0')
    newer('1.2.0', '1.1.9')
    newer('1.0.5', '1.0.4')
  })

  it('compares numeric segments numerically, not lexically', () => {
    newer('1.10.0', '1.2.0')
    newer('1.0.10', '1.0.2')
  })

  it('release > pre-release on the same base', () => {
    newer('1.0.0', '1.0.0-beta.1')
    newer('1.0.0-beta.2', '1.0.0-beta.1')
  })

  it('null versions sort last', () => {
    newer('0.0.1', null)
    assert.ok(compareVersionsDesc(null, '0.0.1') > 0, 'null after a known version')
    equal(null, null)
  })

  it('equal inputs return 0', () => {
    equal('1.2.3', '1.2.3')
  })
})

describe('bundle-finding-index — extract shape variants', () => {
  it('handles `findings` as an array of mixed single + grouped entries', async () => {
    const tag = `mixed-${Date.now()}`
    await seedReport({
      findings: [
        // single Finding
        { id: `${tag}-1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'a' },
        // grouped Finding[]
        [
          { id: `${tag}-2`, severity: 'low', file: `node_modules/${tag}/y.js`, description: 'b' },
          { id: `${tag}-3`, severity: 'low', file: `node_modules/${tag}/y.js`, description: 'c' },
        ],
      ],
    })
    await ensureBundleFindingsIndexed()
    const ids = getPackagesIndex().get(tag).findings.map((f) => f.id).toSorted()
    assert.deepEqual(ids, [`${tag}-1`, `${tag}-2`, `${tag}-3`])
  })

  it('reads `groups` when `findings` is absent (deepview-native dump shape)', async () => {
    const tag = `grouped-${Date.now()}`
    await seedReport({
      groups: [
        [{ id: `${tag}-1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'a' }],
      ],
    })
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.ok(bucket, 'groups-shaped report indexed')
    assert.equal(bucket.findings.length, 1)
  })

  it('silently skips files that fail JSON.parse (markdown imports etc.)', async () => {
    // Save a non-JSON file and verify ensureBundleFindingsIndexed
    // doesn't throw; the file just doesn't contribute anything.
    const name = uniqueName('rpt-md')
    await saveFile(name, '# Not JSON\nplain prose here')
    await ensureBundleFindingsIndexed()
    // Sanity check: a fresh hash from a JSON report still indexes after.
    const tag = `after-skip-${Date.now()}`
    await seedReport({
      findings: [{ id: `${tag}-1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd' }],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(getPackagesIndex().get(tag), 'subsequent JSON report still indexes after a skipped non-JSON one')
  })

  it('inherits run-level meta from the report header field by field', async () => {
    const tag = `meta-${Date.now()}`
    await seedReport({
      type: 'analysis',
      model: 'claude-opus-4-7',
      effort: 'high',
      findings: [
        // No per-finding meta → inherit the header's
        { id: `${tag}-1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'a' },
        // Own model (the deduplicate command's shape) → keeps it, and
        // still inherits the fields it doesn't specify
        { id: `${tag}-2`, severity: 'high', file: `node_modules/${tag}/y.js`, description: 'b', model: 'other-model' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const findings = getPackagesIndex().get(tag).findings
    const f1 = findings.find((f) => f.id === `${tag}-1`)
    const f2 = findings.find((f) => f.id === `${tag}-2`)
    assert.equal(f1.model, 'claude-opus-4-7', 'inherits model from report header')
    assert.equal(f1.effort, 'high', 'inherits effort from report header')
    assert.equal(f2.model, 'other-model', 'preserves per-finding meta')
    assert.equal(f2.type, 'analysis', 'still inherits the header type it lacks')
    assert.equal(f2.effort, 'high', 'still inherits the header effort it lacks')
  })

  it('does NOT inherit report-level meta when data.source is set (codex/claude-security)', async () => {
    const tag = `nosource-${Date.now()}`
    await seedReport({
      type: 'security',
      source: 'claude-security', // opt-out marker
      model: 'should-not-inherit',
      findings: [
        { id: `${tag}-1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'a' },
      ],
    })
    await ensureBundleFindingsIndexed()
    const f = getPackagesIndex().get(tag).findings[0]
    assert.equal(f.model, undefined, 'source-marked report does not stamp meta on findings')
  })
})

describe('bundle-finding-index — subscribe', () => {
  it('fires the listener as new reports get indexed', async () => {
    let calls = 0
    const unsub = subscribeToBundleFindingIndex(() => { calls += 1 })
    const beforeCalls = calls
    const tag = `sub-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'a' },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(calls > beforeCalls, 'subscriber notified after a report indexed')
    unsub()
    const afterUnsub = calls
    const tag2 = `sub2-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag2}-1`, severity: 'low', file: `node_modules/${tag2}/x.js`, description: 'b' },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.equal(calls, afterUnsub, 'unsubscribed listener no longer fires')
  })

  it('listener errors are swallowed (one bad subscriber doesn\'t break the chain)', async () => {
    let goodCalls = 0
    const unsubBad = subscribeToBundleFindingIndex(() => { throw new Error('boom') })
    const unsubGood = subscribeToBundleFindingIndex(() => { goodCalls += 1 })
    const beforeGood = goodCalls
    const tag = `swallow-${Date.now()}`
    await seedReport({
      findings: [
        { id: `${tag}-1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd' },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(goodCalls > beforeGood, 'good subscriber still fires despite bad one throwing')
    unsubBad()
    unsubGood()
  })
})

// Round-12 audit M-A: indexFindingByPackage / indexFindingByRepo used
// to return `false` when a key already existed, even when the call
// had just registered a NEW contributing report against that key.
// `indexOne`'s `added` flag stayed false → no `notify()` fired →
// Packages / Repositories subscribers didn't repaint to reflect the
// new chip. Now both functions return `wasNewReport` (mirroring the
// hash-keyed path's contract) so a fresh contribution surfaces in
// the UI on the next walk.
describe('bundle-finding-index — re-import notifies subscribers (audit round-12 M-A)', () => {
  it('a new report contributing the same dedupe key in a package fires notify', async () => {
    const tag = `pkg-renotify-${Date.now()}`
    // First report — populates the bucket.
    await seedReport({
      findings: [
        { id: `${tag}-shared`, severity: 'high', file: `node_modules/${tag}/a.js`, description: 'd' },
      ],
    })
    await ensureBundleFindingsIndexed()

    // Second report — same dedupe key (id), different report name.
    // Pre-fix `indexFindingByPackage` returned false on the existing
    // key, suppressing notify() for the new contribution.
    let calls = 0
    const unsub = subscribeToBundleFindingIndex(() => { calls += 1 })
    const before = calls
    await seedReport({
      findings: [
        { id: `${tag}-shared`, severity: 'high', file: `node_modules/${tag}/a.js`, description: 'd' },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(calls > before, 'new contribution to existing package key notifies subscribers')
    unsub()
  })

  it('a new report contributing the same dedupe key in a repo fires notify', async () => {
    const tag = `repo-renotify-${Date.now()}`
    const repo = `acme/${tag}`
    await seedReport({
      findings: [
        { id: `${tag}-shared`, severity: 'high', file: 'src/a.js', description: 'd', repo: { github: repo } },
      ],
    })
    await ensureBundleFindingsIndexed()

    let calls = 0
    const unsub = subscribeToBundleFindingIndex(() => { calls += 1 })
    const before = calls
    await seedReport({
      findings: [
        { id: `${tag}-shared`, severity: 'high', file: 'src/a.js', description: 'd', repo: { github: repo } },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.ok(calls > before, 'new contribution to existing repo key notifies subscribers')
    unsub()
  })
})

// `pBucket.repos` powers the Packages view's upstream-link rule
// (`size === 1` → render the GitHub link). Stale entries left behind
// by overwritten / deleted reports either suppress a legitimate link
// (the surviving contributor's URL now has to fight a ghost) or
// surface a stale URL as the canonical upstream. `invalidateName`
// walks the per-package `_repoReports` refcount so a depleted repo is
// pulled out of `pBucket.repos` the moment its last contributor is
// gone.
describe('bundle-finding-index — pBucket.repos pruning on invalidation', () => {
  it('drops a repo URL from pBucket.repos when its sole contributor is deleted', async () => {
    const tag = `repos-prune-${Date.now()}`
    const repoA = `acme/${tag}-a`
    const repoB = `acme/${tag}-b`
    const r1 = await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', repo: { github: repoA } },
      ],
    })
    await seedReport({
      findings: [
        { id: `${tag}-f2`, severity: 'high', file: `node_modules/${tag}/y.js`, description: 'd', repo: { github: repoB } },
      ],
    })
    await ensureBundleFindingsIndexed()

    const beforeBucket = getPackagesIndex().get(tag)
    assert.equal(beforeBucket.repos.size, 2, 'both repos visible before delete')

    await deleteFile(r1)
    const afterBucket = getPackagesIndex().get(tag)
    assert.equal(afterBucket.repos.size, 1, 'repoA pruned with its sole contributor')
    assert.ok(afterBucket.repos.has(repoB), 'repoB survives — its contributor still indexed')
    assert.ok(!afterBucket.repos.has(repoA), 'repoA gone from pBucket.repos')
  })

  it('keeps a repo URL when another report still contributes the same URL', async () => {
    const tag = `repos-shared-${Date.now()}`
    const repo = `acme/${tag}`
    const r1 = await seedReport({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', repo: { github: repo } },
      ],
    })
    await seedReport({
      findings: [
        { id: `${tag}-f2`, severity: 'high', file: `node_modules/${tag}/y.js`, description: 'd', repo: { github: repo } },
      ],
    })
    await ensureBundleFindingsIndexed()
    assert.equal(getPackagesIndex().get(tag).repos.size, 1, 'both reports agree on one repo')

    await deleteFile(r1)
    const bucket = getPackagesIndex().get(tag)
    assert.equal(bucket.repos.size, 1, 'repo URL retained — second report still contributes it')
    assert.ok(bucket.repos.has(repo))
  })

  it('overwriting a report with a new repo URL refreshes pBucket.repos', async () => {
    const tag = `repos-overwrite-${Date.now()}`
    const oldRepo = `acme/${tag}-old`
    const newRepo = `acme/${tag}-new`
    const name = uniqueName('rpt')
    await saveFile(name, JSON.stringify({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', repo: { github: oldRepo } },
      ],
    }))
    await ensureBundleFindingsIndexed()
    assert.ok(getPackagesIndex().get(tag).repos.has(oldRepo), 'old repo seeded')

    // Overwrite — onFileMutated → invalidateName drops old contribution,
    // next ensureBundleFindingsIndexed re-indexes against new content.
    await saveFile(name, JSON.stringify({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', repo: { github: newRepo } },
      ],
    }))
    await ensureBundleFindingsIndexed()
    const bucket = getPackagesIndex().get(tag)
    assert.equal(bucket.repos.size, 1, 'exactly one repo after overwrite')
    assert.ok(bucket.repos.has(newRepo), 'new repo URL replaces the old one')
    assert.ok(!bucket.repos.has(oldRepo), 'old repo URL no longer leaks')
  })

  // Same-report dedupe-key collision: two findings sharing the same `id` (and
  // therefore the same `findingDedupeKey`) but stamping different `repo.github`
  // URLs. The second finding takes the `wasNewReport=false` branch of
  // `addFindingToBucket` (the report name is already in `_keyReports[key]`
  // from the first finding), so historically only the first finding would
  // have been remembered in `contrib.pkg`. The cleanup sweep still has to
  // prune BOTH repos on deletion — guard against any future regression that
  // re-couples the sweep to the wasNewReport gate.
  it('prunes all repos when same-id findings stamp different repos', async () => {
    const tag = `repos-collide-${Date.now()}`
    const repoA = `acme/${tag}-a`
    const repoB = `acme/${tag}-b`
    const r1 = await seedReport({
      findings: [
        { id: `${tag}-shared`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', repo: { github: repoA } },
        { id: `${tag}-shared`, severity: 'high', file: `node_modules/${tag}/x.js`, description: 'd', repo: { github: repoB } },
      ],
    })
    await ensureBundleFindingsIndexed()
    const before = getPackagesIndex().get(tag)
    assert.equal(before.repos.size, 2, 'both repos registered despite key collision')

    await deleteFile(r1)
    assert.equal(getPackagesIndex().get(tag), undefined, 'package cleared entirely with its sole contributor')
  })

  it('drops a deleted report\'s finding from every version it stood at', async () => {
    const tag = `two-versions-${Date.now()}`
    const at = version => ({ id: `${tag}-shared`, severity: 'high', file: `node_modules/.pnpm/${tag}@${version}/node_modules/${tag}/merge.js`, description: 'd' })
    const both = await seedReport({ findings: [at('1.0.0'), at('1.0.1')] })
    const one = await seedReport({ findings: [at('1.0.1')] })
    const other = await seedReport({ findings: [{ id: `${tag}-other`, severity: 'low', file: `node_modules/.pnpm/${tag}@2.0.0/node_modules/${tag}/x.js`, description: 'd' }] })
    await ensureBundleFindingsIndexed()
    const versions = () => [...getPackagesIndex().get(tag).byVersion].map(([version, slot]) => [version, slot.findings.length, [...slot.reports]]).toSorted()
    assert.deepEqual(versions(), [['1.0.0', 1, [both]], ['1.0.1', 1, [both, one]], ['2.0.0', 1, [other]]])
    await deleteFile(one)
    assert.deepEqual(versions(), [['1.0.0', 1, [both]], ['1.0.1', 1, [both]], ['2.0.0', 1, [other]]])
    await deleteFile(both)
    assert.deepEqual(versions(), [['2.0.0', 1, [other]]])
  })

  it('drops a finding\'s file with its last report, whichever path that report gave it', async () => {
    const tag = `two-paths-${Date.now()}`
    const repo = `acme/${tag}`
    for (const [index, key, dir] of [[getPackagesIndex(), tag, `node_modules/${tag}/`], [getRepositoriesIndex(), repo, '']]) {
      const at = (id, file) => seedReport({ findings: [{ id: `${tag}-${id}`, severity: 'high', file, description: 'd', repo: { github: repo } }] })
      const first = await at('shared', `${dir}src/db.js`)
      const second = await at('shared', `packages/core/${dir}src/db.js`)
      await at('other', `${dir}src/z.js`)
      await ensureBundleFindingsIndexed()
      await deleteFile(first)
      assert.equal(index.get(key).findings.length, 2)
      await deleteFile(second)
      for (const bucket of [index.get(key), ...index.get(key).byVersion?.values() ?? []]) {
        assert.deepEqual(bucket.findings.map(f => f.id), [`${tag}-other`])
        assert.deepEqual([...bucket.files], [[`${dir}src/z.js`, bucket.findings]])
      }
    }
  })

  it('keeps unrelated packages\' repos untouched when one report is deleted', async () => {
    const tagA = `repos-isolation-a-${Date.now()}`
    const tagB = `repos-isolation-b-${Date.now()}`
    const repoA = `acme/${tagA}`
    const repoB = `acme/${tagB}`
    const r1 = await seedReport({
      findings: [
        { id: `${tagA}-f1`, severity: 'high', file: `node_modules/${tagA}/x.js`, description: 'd', repo: { github: repoA } },
      ],
    })
    await seedReport({
      findings: [
        { id: `${tagB}-f1`, severity: 'high', file: `node_modules/${tagB}/x.js`, description: 'd', repo: { github: repoB } },
      ],
    })
    await ensureBundleFindingsIndexed()

    await deleteFile(r1)
    assert.equal(getPackagesIndex().get(tagA), undefined, 'package A cleaned up entirely')
    const bucketB = getPackagesIndex().get(tagB)
    assert.ok(bucketB?.repos.has(repoB), 'package B\'s repo untouched by A\'s deletion')
  })
})

// The Repositories view buckets non-deps findings (own source) by
// `repo.github` if the analyzer stamped one, else by the per-report
// URL the user typed into the page-header chip (`saveRepoUrlFor`).
// The index reads that URL once via `loadRepoUrlFor(name)` at indexing
// time, so a later chip edit needs `onRepoUrlChanged` to invalidate
// the report and kick a fresh walk against the new fallback.
describe('bundle-finding-index — user-supplied repo URL as fallback', () => {
  it('buckets non-deps findings under the user-supplied URL when no f.repo.github', async () => {
    const tag = `user-repo-${Date.now()}`
    const repo = `acme/${tag}`
    const name = uniqueName('rpt')
    saveRepoUrlFor(name, repo)
    await saveFile(name, JSON.stringify({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'own source' },
      ],
    }))
    await ensureBundleFindingsIndexed()
    const bucket = getRepositoriesIndex().get(repo)
    assert.ok(bucket, 'own-source findings bucket under user-supplied URL')
    assert.equal(bucket.findings.length, 1)
  })

  it('re-buckets findings when the user-supplied URL changes', async () => {
    const tag = `user-repo-change-${Date.now()}`
    const repoA = `acme/${tag}-a`
    const repoB = `acme/${tag}-b`
    const name = uniqueName('rpt')
    saveRepoUrlFor(name, repoA)
    await saveFile(name, JSON.stringify({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'own source' },
      ],
    }))
    await ensureBundleFindingsIndexed()
    assert.ok(getRepositoriesIndex().get(repoA), 'initial bucket under repoA')

    saveRepoUrlFor(name, repoB)
    // The listener invalidates synchronously and kicks ensure; await it
    // explicitly so the assertion runs after the fresh walk completes.
    await ensureBundleFindingsIndexed()
    assert.equal(getRepositoriesIndex().get(repoA), undefined, 'old bucket pruned')
    assert.ok(getRepositoriesIndex().get(repoB), 'new bucket populated')
  })

  it('drops findings from the index when the user clears the URL and no other repo signal exists', async () => {
    const tag = `user-repo-clear-${Date.now()}`
    const repo = `acme/${tag}`
    const name = uniqueName('rpt')
    saveRepoUrlFor(name, repo)
    await saveFile(name, JSON.stringify({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'own source' },
      ],
    }))
    await ensureBundleFindingsIndexed()
    assert.ok(getRepositoriesIndex().get(repo), 'bucket present pre-clear')

    saveRepoUrlFor(name, '')
    await ensureBundleFindingsIndexed()
    assert.equal(getRepositoriesIndex().get(repo), undefined, 'bucket dropped after URL cleared')
  })

  it('keeps the analyzer-stamped repo when the user clears the fallback', async () => {
    // `f.repo.github` wins over the user-supplied fallback in `repoOf`,
    // so clearing the chip should NOT evict findings that carry their
    // own analyzer-stamped repo URL.
    const tag = `user-repo-coexist-${Date.now()}`
    const stamped = `acme/${tag}-stamped`
    const chipUrl = `acme/${tag}-chip`
    const name = uniqueName('rpt')
    saveRepoUrlFor(name, chipUrl)
    await saveFile(name, JSON.stringify({
      findings: [
        { id: `${tag}-f1`, severity: 'high', file: 'src/a.js', description: 'd', repo: { github: stamped } },
      ],
    }))
    await ensureBundleFindingsIndexed()
    assert.ok(getRepositoriesIndex().get(stamped), 'analyzer-stamped wins over chip URL')
    assert.equal(getRepositoriesIndex().get(chipUrl), undefined, 'chip URL not used when stamp present')

    saveRepoUrlFor(name, '')
    await ensureBundleFindingsIndexed()
    assert.ok(getRepositoriesIndex().get(stamped), 'stamped bucket survives chip clear')
  })

  it('buckets stamped own-source findings under the chip URL when no f.repo.github', async () => {
    // The user's scenario: DeepView JSON stamps `package.npm.name` on
    // own-source findings (the user's project as a "package") but
    // doesn't stamp `f.repo.github`. The user sets the project repo
    // via the chip; those findings should surface in the Repositories
    // view under the chip URL, even though they ALSO appear in
    // Packages via the stamp.
    const tag = `stamped-fallback-${Date.now()}`
    const repo = `acme/${tag}`
    const name = uniqueName('rpt')
    saveRepoUrlFor(name, repo)
    await saveFile(name, JSON.stringify({
      findings: [
        {
          id: `${tag}-f1`,
          severity: 'high',
          file: 'src/own.js',
          description: 'own source, stamped pkg, no repo signal of its own',
          package: { npm: { name: tag } },
        },
      ],
    }))
    await ensureBundleFindingsIndexed()
    assert.ok(getPackagesIndex().get(tag), 'still lands in packages via stamp')
    const repoBucket = getRepositoriesIndex().get(repo)
    assert.ok(repoBucket, 'ALSO lands in repositories via chip URL fallback')
    assert.equal(repoBucket.findings.length, 1, 'the stamped own-source finding surfaces')
  })
})
