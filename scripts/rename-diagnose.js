#!/usr/bin/env node
// Why Compare pairs two npm versions' files as it does: each pair found, and for each removed script or style
// sheet left unpaired, the added ones it comes closest to, by git's score and by text form (renamesByForm).
//
//   node scripts/rename-diagnose.js <name> <old version> <new version>
//   node scripts/rename-diagnose.js <name>@<old> <name>@<new>
import { parseArgs } from 'node:util'
import { bundlePkgOf } from '../common/bundle-pkg-of.js'
import { prepareComparison } from '../common/bundle-comparison.js'
import { npmComparedSide } from '../server-managed/comparison.ts'
import { readTarballFiles } from '../server-managed/npm-loads.ts'
import { NPM_REGISTRY } from '../server-managed/npm-packages.ts'

const compare = import.meta.resolve('@preventive/compare/pretty.js')
const { MAX_SCORE, PUNCTUATION, similarity, spanCounts } = await import(new URL('./src/similarity.js', compare).href)
const { scriptForm } = await import(new URL('./src/form.js', compare).href)

const USAGE = 'Usage: node scripts/rename-diagnose.js <name> <old version> <new version> [--candidates N]'
const { values: options, positionals } = parseArgs({ allowPositionals: true, options: { candidates: { type: 'string', default: '3' }, help: { type: 'boolean', short: 'h' } } })
const specs = positionals.length === 2 ? positionals.map(spec => /^(@?[^@]+)@(.+)$/u.exec(spec)?.slice(1)) : [[positionals[0], positionals[1]], [positionals[0], positionals[2]]]
if (options.help || specs.some(spec => !spec?.[0] || !spec[1])) {
  console.log(USAGE)
  process.exit(options.help ? 0 : 2)
}

// As compareTrees runs them for Compare (bundle-compare-diff.js renamesOf): git's 50%, renamesByForm's stricter 75%,
// within a package, past 250 removed by 250 added files scored no more.
const MINIMUM = MAX_SCORE / 2, RENAME_LIMIT = 250, STRICTER = MINIMUM + (MAX_SCORE - MINIMUM) / 2
const FAMILY = /\.(?:[cm]?[jt]sx?|css|scss|sass|less)$/u

async function versionFiles(name, version) {
  const doc = await fetch(`${NPM_REGISTRY}/${name.replace('/', '%2f')}/${encodeURIComponent(version)}`)
  if (!doc.ok) throw new Error(`${name}@${version}: the registry answered ${doc.status}`)
  const { dist } = await doc.json()
  const tarball = await fetch(dist.tarball)
  if (!tarball.ok) throw new Error(`${name}@${version}: its tarball answered ${tarball.status}`)
  return { integrity: dist.integrity, files: await readTarballFiles(new Uint8Array(await tarball.arrayBuffer())) }
}

const [old, fresh] = await Promise.all(specs.map(([name, version]) => versionFiles(name, version)))
const base = npmComparedSide(old.integrity, old.files), other = npmComparedSide(fresh.integrity, fresh.files)
const { files, totals } = prepareComparison(base, other)
const texts = side => new Map(side.json.sources.map((path, i) => [path, side.json.sourcesContent[i]]))
const [oldTexts, newTexts] = [texts(base), texts(other)]

console.log(`== ${specs[0].join('@')} → ${specs[1].join('@')} ==`)
console.log(`  ${old.files.length} files → ${fresh.files.length}; changed ${files.changed.length} (renamed ${totals.renamedFiles ?? 0}), removed ${files.onlyBase.length}, added ${files.onlyOther.length}`)

const renamed = files.changed.filter(row => row.renamedFrom)
console.log(`\n== renamed (${renamed.length}) ==`)
for (const row of renamed) console.log(`  ${row.renamedFrom} → ${row.path}${row.modified ? ', edited' : ''}`)

// A file as compareTrees read it: text tagged as such (treeData), else nothing to score.
const dataOf = text => (typeof text === 'string' ? new TextEncoder().encode(`\0text\0${text.toWellFormed()}`) : null)
const cache = new Map()
const counted = (data, ends) => cache.get(data) ?? cache.set(data, spanCounts(data, ends)).get(data)
const percent = score => `${Math.trunc(score * 100 / MAX_SCORE)}%`
const gitScore = (a, b) => similarity(a, b, 0, data => counted(data))
const forms = new Map()
const formOf = (text, path) => forms.get(path) ?? forms.set(path, typeof text === 'string' && FAMILY.test(path) ? new TextEncoder().encode(scriptForm(`\0text\0${text.toWellFormed()}`)) : null).get(path)
const formScore = (a, b) => similarity(a, b, 0, data => counted(data, PUNCTUATION))

const removed = files.onlyBase.map(row => ({ path: row.path, text: oldTexts.get(row.basePath ?? row.path) }))
const added = files.onlyOther.map(row => ({ path: row.path, text: newTexts.get(row.path) }))
const groupOf = path => bundlePkgOf(path)
const byGroup = list => Map.groupBy(list, file => groupOf(file.path))
const [removedBy, addedBy] = [byGroup(removed), byGroup(added)]

console.log(`\n== removed, left unpaired (${removed.length}) ==`)
for (const file of removed) {
  const group = groupOf(file.path), rivals = addedBy.get(group) ?? []
  const family = FAMILY.test(file.path), text = typeof file.text === 'string'
  const why = text ? family ? null : 'no script or style sheet: never paired by form' : 'not text: paired by its digest alone'
  const limited = rivals.length === 0 ? `no file added in its package (${group})`
    : removedBy.get(group).length * rivals.length > RENAME_LIMIT * RENAME_LIMIT ? `past the rename limit in ${group}: ${removedBy.get(group).length} removed × ${rivals.length} added`
    : null
  console.log(`  ${file.path}${why || limited ? `: ${why ?? limited}` : ''}`)
  if (!text || limited) continue
  const scored = rivals.filter(rival => typeof rival.text === 'string').map(rival => {
    const git = gitScore(dataOf(file.text), dataOf(rival.text))
    const form = formOf(file.text, `a\0${file.path}`) && formOf(rival.text, `b\0${rival.path}`) ? formScore(formOf(file.text, `a\0${file.path}`), formOf(rival.text, `b\0${rival.path}`)) : 0
    return { path: rival.path, git, form }
  }).toSorted((x, y) => Math.max(y.git, y.form) - Math.max(x.git, x.form)).slice(0, Number(options.candidates))
  for (const { path, git, form } of scored) {
    const note = git >= MINIMUM ? 'git pairs at this, so another pair took one of them' : form >= STRICTER ? 'form pairs at this, so another pair took one of them' : `below ${percent(MINIMUM)} by git and ${percent(STRICTER)} by form`
    console.log(`    → ${path}: git ${percent(git)}, form ${percent(form)} (${note})`)
  }
}
console.log(`\n== added, left unpaired (${added.length}) ==`)
for (const file of added) console.log(`  ${file.path}`)
