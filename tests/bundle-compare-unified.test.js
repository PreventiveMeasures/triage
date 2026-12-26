import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyChangeSet, parseDiff } from '@preventive/diff'
import { unifiedDiff, unifiedSections } from '../ui/view/bundle-compare-unified.js'
import { comparisonFileList } from '../ui/view/bundle-compare-files.js'
import { reviewLayout } from '../ui/view/review-layout.js'
import { prepareComparison } from '../common/bundle-comparison.js'

// A version's files, as npm-package.js reads them (bundle-sources.js
// fileRowDetails): text, or a digest in place of what isn't.
const version = (integrity, files) => ({ integrity, kind: 'sourcemap', size: 0,
  json: { version: 3, sources: Object.keys(files), sourcesContent: Object.values(files).map(text => typeof text === 'string' ? text : null) },
  fileSizes: new Map(), npmBinaries: new Map(Object.entries(files).filter(([, text]) => typeof text !== 'string').map(([path, digest]) => [path, digest])) })
const rowsOf = (before, after) => {
  const [base, other] = [version('sha512-a', before), version('sha512-b', after)]
  return comparisonFileList(base, other, prepareComparison(base, other)).toSorted((a, b) => a.path.localeCompare(b.path))
}

// Each file's text after the diff, as a patch tool takes it to the base's files.
function applied(text, files) {
  const out = new Map(Object.entries(files))
  for (const file of parseDiff(text)) {
    const [from, to] = [file.old, file.new].map(name => name === '/dev/null' ? null : name.replace(/^[ab]\//u, ''))
    const result = applyChangeSet(from === null ? '' : out.get(from), file.blocks)
    if (from !== null) out.delete(from)
    if (to !== null) out.set(to, result)
  }
  return Object.fromEntries([...out].toSorted(([a], [b]) => a.localeCompare(b)))
}

test('a comparison of text is one diff as diff -ruN prints it, each file under its paths, a renamed one removed and added', () => {
  const before = { 'lib/index.js': '1\n2\n3\n4\n5\n6\n7\n8\n9\n', 'gone.js': 'bye\n', 'old.js': 'kept\nas is\n', 'crlf.txt': 'a\r\nb\r\n' }
  const after = { 'lib/index.js': '1\n2\n3\nfour\n5\n6\n7\n8\nnine', 'new file.js': 'hi\n', 'moved.js': 'kept\nas is\n', 'crlf.txt': 'a\r\nc\r\n' }
  const rows = rowsOf(before, after)
  assert.deepEqual(rows.filter(row => row.kind === 'renamed').map(row => [row.basePath, row.path]), [['old.js', 'moved.js']], 'the comparison pairs a moved file')
  const text = unifiedDiff(unifiedSections(rows))
  assert.equal(text, [
    '--- a/crlf.txt', '+++ b/crlf.txt', '@@ -1,2 +1,2 @@', ' a\r', '-b\r', '+c\r',
    '--- a/gone.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
    '--- a/lib/index.js', '+++ b/lib/index.js', '@@ -1,9 +1,9 @@', ' 1', ' 2', ' 3', '-4', '+four', ' 5', ' 6', ' 7', ' 8', '-9', '+nine', '\\ No newline at end of file',
    '--- a/old.js', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-kept', '-as is',
    '--- /dev/null', '+++ b/moved.js', '@@ -0,0 +1,2 @@', '+kept', '+as is',
    '--- /dev/null', '+++ b/new file.js\t', '@@ -0,0 +1 @@', '+hi', '',
  ].join('\n'), 'a path with a space ends in a tab, for patch to read it whole')
  assert.deepEqual(applied(text, before), Object.fromEntries(Object.entries(after).toSorted(([a], [b]) => a.localeCompare(b))))
})

test('a file moved where an alias is added anew is that path changed, as diff -ruN has it, and a copied one added, its source as it is', () => {
  const fns = from => Array.from({ length: 12 }, (_, i) => `export function f${from + i}() {\n  return ${from + i}\n}\n`).join('')
  const alias = "export * from './curve.native.mjs'\n", code = fns(0) + fns(12)
  const before = { 'curve.mjs': code, 'split.mjs': fns(24) + fns(36) }
  const after = { 'curve.mjs': alias, 'curve.native.mjs': `${code}// moved\n`, 'split.mjs': fns(36), 'part.mjs': fns(24) }
  const rows = rowsOf(before, after)
  assert.deepEqual(rows.map(row => [row.path, row.kind, row.renamedFrom ?? row.copiedFrom ?? null]), [
    ['curve.mjs', 'added', null], ['curve.native.mjs', 'renamed', 'curve.mjs'], ['part.mjs', 'copied', 'split.mjs'], ['split.mjs', 'changed', null]])
  const sections = unifiedSections(rows)
  assert.deepEqual(sections.map(({ from, to }) => [from, to]), [['curve.mjs', 'curve.mjs'], [null, 'curve.native.mjs'], [null, 'part.mjs'], ['split.mjs', 'split.mjs']])
  assert.deepEqual(applied(unifiedDiff(sections), before), Object.fromEntries(Object.entries(after).toSorted(([a], [b]) => a.localeCompare(b))))
})

test('a version whose files moved under a directory removes and adds each, those left alike too, and changes a path an alias stays at', () => {
  const before = { 'package.json': '{"main":"index.js"}\n', 'index.js': 'module.exports = 1\n', 'util.js': 'exports.a = 1\n', 'extra.js': 'exports.b = 1\n', 'same.js': 'alike\n', 'renamed.js': 'named so\n' }
  const after = { 'package.json': '{"main":"dist/index.js"}\n', 'dist/index.js': before['index.js'], 'dist/util.js': before['util.js'], 'dist/extra.js': 'exports.b = 2\n',
    'dist/same.js': 'alike\n', 'dist/anew.js': 'named so\n', 'index.js': "module.exports = require('./dist')\n", 'extra.js': "module.exports = require('./dist/extra')\n", 'same.js': 'alike\n' }
  for (const [from, to] of [[before, after], [after, before]]) {
    const [base, other] = [version('sha512-a', from), version('sha512-b', to)], diff = prepareComparison(base, other)
    assert.notEqual(diff.files.root, null, 'the root moved')
    const { files, sections } = reviewLayout(base, other, diff)
    assert.equal(files.some(({ path }) => path.endsWith('util.js')), false, 'no row for a file alike')
    const paths = sections.flatMap(section => [...new Set([section.from, section.to])]).filter(path => path !== null)
    assert.deepEqual(paths, [...new Set(paths)], 'each path once, as git apply takes them')
    assert.equal(paths.includes('same.js'), false)
    assert.deepEqual(applied(unifiedDiff(sections), from), Object.fromEntries(Object.entries(to).toSorted(([a], [b]) => a.localeCompare(b))))
  }
})

test('a file whose contents read the same writes nothing, and an empty one added or removed its headers alone', () => {
  const rows = [{ path: 'same.js', kind: 'changed', modified: false, before: 'x\n', after: 'x\n' },
    { path: 'routed.js', kind: 'repointed', before: '\u202E', after: '\u202E' }]
  assert.deepEqual(unifiedSections(rows), [], 'nothing to copy, and what is not in it not asked of')
  assert.equal(unifiedDiff(unifiedSections([{ path: 'empty.js', kind: 'added', before: '', after: '' }, { path: 'blank.js', kind: 'removed', before: '', after: '' }])),
    '--- /dev/null\n+++ b/empty.js\n--- a/blank.js\n+++ /dev/null\n')
})

test('a diff of anything but text, of a character the viewer boxes or of a path no header holds is none', () => {
  const text = { path: 'index.js', kind: 'changed', before: 'a\n', after: 'b\n' }
  assert.equal(unifiedSections(rowsOf({ 'logo.png': { size: 3, digest: 'one' } }, { 'logo.png': { size: 3, digest: 'two' } })), null, 'bytes not UTF-8')
  assert.equal(unifiedSections([text, { path: 'logo.png', kind: 'added', before: '', after: { format: 'digest', size: 3, digest: 'two' } }]), null)
  for (const after of ['if (x\u202E) {}\n', 'a\u00A0b\n', `x${String.fromCodePoint(0xE0041)}\n`, 'lone \uD800\n', '\uFEFFa\n', 'a\u200Bb\n', 'a\rb\n', 'last\r']) {
    assert.equal(unifiedSections([text, { ...text, after }]), null, JSON.stringify(after))
  }
  assert.equal(unifiedSections([{ ...text, before: 'a\u202E\n', after: 'b\u202E\n' }]), null, 'in the lines no hunk shows too')
  for (const path of ['a\tb.js', 'a\nb.js', 'a\u202E.js', 'a\u200B.js']) assert.equal(unifiedSections([{ ...text, path }]), null, JSON.stringify(path))
  assert.equal(unifiedSections([{ ...text, after: '👩\u{1F3FD}\u200D💻 ❤\uFE0F\n' }]).length, 1, 'an emoji\'s joiners and selectors are text')
})
