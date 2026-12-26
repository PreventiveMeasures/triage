import { dependencyDirectory } from '../../client/dependency-paths.js'
import { SEVERITIES, SEVERITY_ORDER, correctedVariants, descriptionSections, displayedSeverity, effectiveSeverity, evidenceNote, fenceRanges, findingDisplayName, findingTitle, hasSeverityCorrection, inFence, isHttpUrl, locationLabel, prettyModel, repoDirectory, reportRepoGithub, revalidateKindOf, runMetaLine, splitDescription, stripExportMarker, titledDescription, unescapeMd } from '@preventive/report'
import { html, nothing } from 'lit'
// Direct relative imports, NOT `#client/index.js`: this module rides in the
// lazy graph bundle, and the aggregator would drag in the whole client layer.
import { parseFindingUrl } from '../../client/finding-link.js'
import { formatBytes as formatByteSize } from '../scan/metrics.js'
import { NOT_REVALIDATED_FILTER, REVALIDATE_FILTERS, hasRevalidateStamp } from '../../common/finding-filters.js'
import { ignoresOwnRepo } from '../../common/finding-repo.js'
import { asCommit, repoCommit, sameRepoSlug } from '../../common/repo-commit.js'
import { codeSpan } from './code-span.js'
export { PARTIAL_MODES, REVALIDATE_FILTERS, revalidateFilterKinds, revalidateFilterOption } from '../../common/finding-filters.js'
// `isHttpUrl` is the one http(s) gate every `<a>` in the viewer goes through.
export { SEVERITIES, SEVERITY_ORDER, correctedVariants, descriptionSections, displayedSeverity, effectiveSeverity, evidenceNote, findingDisplayName, findingTitle, hasSeverityCorrection, isHttpUrl, locationLabel, prettyModel, splitDescription, stripExportMarker, titledDescription }

// ── Revalidation layer ───────────────────────────────────────────────
// Set per render; the toolbar's "App" switch turns it off (`revalidateKind` answers '').
// ON by default so a helper reached before the first render sees the default app view.
let revalidationOn = true

// Upstream findings describe the dependency itself, so app-specific verdicts
// stay hidden there without changing the reader's saved App switch setting.
export function configureRevalidation(on, upstreamOnly = false) {
  revalidationOn = on !== false && !upstreamOnly
}

export function revalidationShown() { return revalidationOn }

export function revalidateKind(f) {
  return revalidationOn ? revalidateKindOf(f) : ''
}

// Past the switch: the markdown export names the layer even when it is off.
export function hasRevalidateField(f) { return revalidateKindOf(f) !== '' }

// Only where the pass judged something: with only `revalidation` stamps,
// dropping the layer would only lose the pass's rows. Read raw, so the
// answer doesn't follow the switch.
export function canDropRevalidation(reports) {
  return reports.some((r) => (r.groups ?? []).some((g) => g.some(hasRevalidateStamp)))
}

// The verdict, or null — `revalidation` names the pass, not a verdict.
export function revalidateStamp(f) {
  const kind = revalidateKind(f)
  return kind && kind !== 'revalidation' ? kind : null
}

export function isRevalidation(f) {
  return revalidateKind(f) === 'revalidation'
}

// A confidence on a ruled-out finding is a claim the pass withdrew, so the
// range reads it as 0 (filters.js).
const RULED_OUT = new Set(['refuted', 'unreachable'])

export function isRuledOut(f) {
  return RULED_OUT.has(revalidateKind(f))
}

// Not revalidated is offered only beside a stamp: with none on screen every
// row is "not revalidated", and the option would filter nothing.
export function reachableRevalidateFilters(kinds, unrevalidated = false) {
  const present = new Set(kinds)
  present.delete('')
  const options = REVALIDATE_FILTERS.filter((o) => o.kinds.some((k) => present.has(k)))
  return unrevalidated && present.size > 0 ? [...options, NOT_REVALIDATED_FILTER] : options
}

// ── Dependency directory ─────────────────────────────────────────────
// ONE deps dir is active, chosen from the whole loaded set, as `vendor/` or `dependencies/`
// may be source dirs elsewhere; matchers rebuild only when it changes, so `isModule` stays cheap.

function depsSegRe(dir) { return new RegExp(`(^|/)${dir}/`, 'u') }
// Captures `<rest>` of `<dir>/<pkg or @scope/pkg>/<rest>`; greedy, so the
// innermost package of a nested layout.
function depsStripRe(dir) { return new RegExp(`^(?:.*/)?${dir}/(?:@[^/]+/[^/]+|[^/]+)/(.*)$`, 'u') }

const NODE_MODULES_RE = depsSegRe('node_modules')
const VENDOR_RE = depsSegRe('vendor')

let depsDir = 'node_modules'
let moduleRe = depsSegRe(depsDir)
let stripRe = depsStripRe(depsDir)

// The per-render configure calls key on report identity: an ingested
// report's paths and stamps never change.
const sameItems = (kept, now) => kept?.length === now.length && kept.every((x, i) => x === now[i])

let depsDirReports = null
export function configureDepsDir(reports) {
  if (sameItems(depsDirReports, reports)) return
  depsDirReports = [...reports]
  const dir = dependencyDirectory(reports)
  if (dir === depsDir) return
  depsDir = dir
  moduleRe = depsSegRe(dir)
  stripRe = depsStripRe(dir)
}

export function depsDirName() { return depsDir }

export function isModule(file) {
  return moduleRe.test(file)
}

// Findings whose `isUpstream` was derived here, so may be revised.
const derivedUpstream = new WeakSet()

// Not done at ingest: the dir is chosen from the whole set, which grows as a
// workspace ingests report by report, so derived flags are re-derived every
// render. Returns whether any flag changed.
export function stampUpstreamFindings(reports) {
  let changed = false
  for (const r of reports ?? []) {
    for (const g of r.groups ?? []) {
      for (const f of g) {
        if (f.isApp !== false) continue
        const derived = derivedUpstream.has(f)
        if ('isUpstream' in f && !derived) continue
        if (isModule(f.file)) {
          if (f.isUpstream !== true) changed = true
          f.isUpstream = true
          derivedUpstream.add(f)
        } else if (derived) {
          changed = true
          delete f.isUpstream
          derivedUpstream.delete(f)
        }
      }
    }
  }
  return changed
}

// By ANY marker, as missing one links into a repo that lacks the file;
// `dependencies` only when active, too ordinary a folder name otherwise.
function hasDependencyMarker(file) {
  const s = typeof file === 'string' ? file : ''
  return NODE_MODULES_RE.test(s) || VENDOR_RE.test(s) || moduleRe.test(s)
}

// The innermost installed package a path belongs to. The whole prefix is the
// identity: two installs of `lodash` are two copies.
const NODE_PKG_ROOT_RE = /^(.*(?:^|\/)node_modules\/(?:@[^/]+\/[^/]+|[^/]+))(?:\/|$)/u

function nodePackageRoot(file) {
  return NODE_PKG_ROOT_RE.exec(typeof file === 'string' ? file : '')?.[1] ?? null
}

// `{ npm: { name, version } }` → `npm:name@version` (version empty where none).
function packageStampKey(stamp) {
  if (stamp === null || typeof stamp !== 'object') return null
  for (const [ecosystem, pkg] of Object.entries(stamp)) {
    if (typeof pkg?.name === 'string' && pkg.name !== '') return `${ecosystem}:${pkg.name}@${typeof pkg.version === 'string' ? pkg.version : ''}`
  }
  return null
}

// Upstreams loaded findings name AT A COMMIT (HEAD need not be the installed
// version), by install path (per report: another's may be another version)
// and by package@version; disagreeing findings leave the key null.
let dependencyRepoKeys = null
let dependencyRepos = { byRoot: new Map(), byPackage: new Map() }
const reportKeyOf = (f) => `${f?._managedReportId ?? ''}\0${f?._reportName ?? ''}`
const installKey = (f, root) => `${reportKeyOf(f)}\0${root}`
const repoSlugOf = (target) => reportRepoGithub({ repo: { github: target.id } }) ?? target.id
// Null where they name different places; a short hash and the full one it
// abbreviates are one commit, the longer kept.
function agreeingRepo(known, repo) {
  if (known === null) return null
  const now = repoTarget(repo), was = repoTarget(known)
  const [a, b] = [was.commit.toLowerCase(), now.commit.toLowerCase()]
  if (!sameRepoSlug(repoSlugOf(was), repoSlugOf(now)) || was.prefix !== now.prefix || !(a.startsWith(b) || b.startsWith(a))) return null
  return b.length > a.length ? repo : known
}
export function configureDependencyRepos(reports) {
  const list = Array.isArray(reports) ? reports : []
  const keys = list.flatMap((r) => [r, r?.groups])
  if (sameItems(dependencyRepoKeys, keys)) return
  dependencyRepoKeys = keys
  const byPackage = new Map(), byRoot = new Map()
  const note = (map, key, repo) => map.set(key, map.has(key) ? agreeingRepo(map.get(key), repo) : repo)
  for (const r of list) {
    for (const g of r?.groups ?? []) {
      for (const f of g) {
        if (!f || f._repoIgnored || ignoresOwnRepo(f, f._repoFallback)) continue
        const target = repoTarget(f.repo)
        if (!target.id || !target.commit) continue
        const root = nodePackageRoot(f.file)
        const pkg = packageStampKey(f.package)
        if (root !== null) {
          const key = installKey(f, root)
          const known = byRoot.get(key)
          const repo = known === undefined ? f.repo : known && known.pkg === pkg ? agreeingRepo(known.repo, f.repo) : null
          byRoot.set(key, repo && { repo, pkg })
        }
        if (pkg !== null && !pkg.endsWith('@')) note(byPackage, pkg, f.repo)
      }
    }
  }
  dependencyRepos = { byRoot, byPackage }
}

// A date as a list shows it: its day and month, and its year where it isn't this one's.
export function listDate(time) {
  const date = new Date(time)
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' } })
}

// Null for a missing value, so callers can drop the chip.
export function formatBytes(n) {
  return Number.isFinite(n) ? formatByteSize(n) : null
}

// Whole segments only, and never ending in a `@scope` or `node_modules`
// segment, which name the package each file belongs to.
export function stripCommonPathPrefix(paths) {
  if (paths.length <= 1) return { prefix: '', stripped: [...paths] }
  const split = paths.map((p) => p.split('/'))
  const minLen = Math.min(...split.map((s) => s.length))
  let prefixLen = 0
  while (prefixLen < minLen - 1 && split.every((s) => s[prefixLen] === split[0][prefixLen])) prefixLen++
  if (prefixLen > 0 && split[0][prefixLen - 1].startsWith('@')) prefixLen--
  if (prefixLen > 0 && split[0][prefixLen - 1] === 'node_modules') prefixLen--
  if (prefixLen === 0) return { prefix: '', stripped: [...paths] }
  return { prefix: `${split[0].slice(0, prefixLen).join('/')}/`, stripped: split.map((s) => s.slice(prefixLen).join('/')) }
}

// `<deps-dir>/<pkg>/lib/foo.js` → `lib/foo.js`, as rooted in the package's repo.
function stripPackagePrefix(file) {
  return file.match(stripRe)?.[1] ?? file
}

// The search haystack, kept per finding and layer state: asked of every
// finding on every keystroke. Triage comments and fixes are matched by filters.js.
const findingTexts = { on: new WeakMap(), off: new WeakMap() }
export function findingText(f) {
  const kept = revalidationOn ? findingTexts.on : findingTexts.off
  let text = kept.get(f)
  if (text === undefined) {
    // The pass's words leave the haystack with the layer.
    const reval = revalidationOn ? [revalidateStamp(f), f.revalidateVerdict, f.revalidateRecommendation] : []
    text = [f.file, f.title, f.description, f.impact, f.reproduction, evidenceMarkdown(f), f.recommendation, f.confidenceReason, ...reval, f.discoveredIn, f.repo?.github].filter(Boolean).join('\n').toLowerCase()
    kept.set(f, text)
  }
  return text
}

export function forgetFindingText(f) {
  findingTexts.on.delete(f)
  findingTexts.off.delete(f)
}

export function formatRunMeta(f) {
  const category = typeof f?.category === 'string' ? f.category.trim() : ''
  return [category, runMetaLine(f, revalidationOn)].filter(Boolean).join(' · ')
}

export function commonPrefix(strings) {
  if (strings.length === 0) return ''
  let prefix = strings[0]
  for (let i = 1; i < strings.length; i++) {
    while (prefix && !strings[i].startsWith(prefix)) prefix = prefix.slice(0, -1)
    if (!prefix) return ''
  }
  return prefix
}

// A github.com URL as its bare `user/repo` slug, so typed URLs and analyzer
// slugs label and key the same.
export function prettyRepoLabel(s) {
  if (!s) return ''
  const m = s.match(/github\.com\/([^/?#]+\/[^/?#]+?)(?:\.git)?(?:[/?#]|$)/iu)
  return m ? m[1] : s
}

// A typed repo (URL, `github.com/user/repo` or a slug) as a base URL: a GitHub
// one without the page, query or `.git` it was copied with.
export function repoBaseUrl(s) {
  if (typeof s !== 'string') return null
  const slug = reportRepoGithub({ repo: { github: s } })
  if (slug) return `https://github.com/${slug}`
  const trimmed = s.trim().replace(/\/$/u, '')
  if (!trimmed) return null
  if (/^https?:\/\//iu.test(trimmed)) return trimmed
  if (/^github\.com\//iu.test(trimmed)) return `https://${trimmed}`
  return `https://github.com/${trimmed}`
}

// `name@1.2.3` or `@scope/name@1.2.3`: a dependency, not a path. The only
// slash allowed is the scope's, so `src/@types/x.d.ts` never matches.
const PKG_REF_RE = /^(?:@[\w.-]+\/)?[\w.-]+@[^/\s@]+$/u
export function isPkgRef(file) {
  return PKG_REF_RE.test(file || '')
}

// A slug or typed URL, or a `{ github, directory, commit }` stamp whose
// `directory` prefixes paths in that repo only.
function repoTarget(repo) {
  if (repo == null || typeof repo === 'string') return { id: repo ?? '', prefix: '', commit: '' }
  const dir = repoDirectory(repo)
  return { id: typeof repo.github === 'string' ? repo.github : '', prefix: dir ? `${dir}/` : '', commit: repoCommit(repo) }
}

// A path as a URL takes it. Parentheses too, which would end the markdown link
// it goes in; a Windows path's separators as a browser would read them.
const urlPath = (path) => encodeURI(path.replaceAll('\\', '/').toWellFormed())
  .replaceAll(/[?#()]/gu, (c) => `%${c.codePointAt(0).toString(16).toUpperCase()}`)

// The finding's own `repo` wins. The revision is the one the report read, so
// anchors survive branch moves: own commit, the report's for the same repo,
// `auditedCommit` (not for a dependency), HEAD. Never `commitHash` (the bug's origin).
export function fileUrl(file, repo, repoFallback, auditedCommit = '') {
  if (isPkgRef(file)) return null
  const own = repoTarget(repo)
  const fallback = repoTarget(repoFallback)
  const audited = asCommit(auditedCommit)
  if (own.id) {
    const slug = reportRepoGithub({ repo: { github: own.id } })
    const base = repoBaseUrl(slug ?? own.id)
    const sameRepo = sameRepoSlug(slug, reportRepoGithub({ repo: { github: fallback.id } }))
    const ref = own.commit || (sameRepo ? fallback.commit : '')
      || (sameRepo || !hasDependencyMarker(file) ? audited : '') || 'HEAD'
    return `${base}/blob/${ref}/${urlPath(`${own.prefix}${stripPackagePrefix(file)}`)}`
  }
  if (isModule(file)) return null
  const base = repoBaseUrl(fallback.id)
  if (!base) return null
  return `${base}/blob/${fallback.commit || audited || 'HEAD'}/${urlPath(`${fallback.prefix}${file}`)}`
}

// `text`, a link where there is a `url`.
export const externalLink = (url, text) => url ? html`<a href=${url} target="_blank" rel="noopener">${text}</a>` : text

// The finding's own link minus its line anchor, so header and lines name one revision.
export function fileLink(f, repoFallback) {
  const url = findingUrl(f, repoFallback)
  return externalLink(url && stripLineAnchor(url), f?.file ?? '')
}

// Only our own `#L42` / `#L10-L20` anchors.
function stripLineAnchor(url) {
  return url.replace(GH_LINE_ANCHOR_RE, '')
}

function lineAnchor({ start, end }) {
  return end > start ? `#L${start}-L${end}` : `#L${start}`
}

// Every finding-level link goes through here. A markdown import's own http
// `location` beats the reconstruction.
export function findingUrl(f, repoFallback) {
  if (!f) return null
  if (isHttpUrl(f.location)) return f.location
  const url = fileUrl(f.file, f.repo, repoFallback, f.auditedCommit)
  if (!url) return null
  const range = lineRange(f.line)
  if (range) return `${url}${lineAnchor(range)}`
  const lineNum = parseInt(f.line, 10)
  return Number.isFinite(lineNum) ? `${url}#L${lineNum}` : url
}

// A GitHub blob / tree / blame URL as `owner/repo/path/to/file.ts:20-30`,
// else ''.
const GH_BLOB_RE = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/(?:blob|tree|blame)\/[^/\s]+\/(\S+)$/u
const GH_LINE_ANCHOR_RE = /#L(\d+)(?:-L?(\d+))?$/u

export function githubRefLabel(url) {
  const m = typeof url === 'string' ? GH_BLOB_RE.exec(url) : null
  if (!m) return ''
  const anchor = GH_LINE_ANCHOR_RE.exec(m[2])
  let path = anchor ? m[2].slice(0, anchor.index) : m[2]
  try { path = decodeURIComponent(path) } catch {} // Shown as written.
  if (!anchor) return `${m[1]}/${path}`
  return `${m[1]}/${path}:${anchor[2] ? `${anchor[1]}-${anchor[2]}` : anchor[1]}`
}

// [prose, fence, prose, …, prose], prose '' where a fence sits at either end.
function fenceSplit(text, ranges) {
  const parts = []
  let last = 0
  for (const [start, end] of ranges) {
    parts.push(text.slice(last, start), text.slice(start, end))
    last = end
  }
  parts.push(text.slice(last))
  return parts
}

// ── Reflow ───────────────────────────────────────────────────────────
// Hard-wrapped report markdown renders ragged in a wider card, so a paragraph is joined into
// one run unless a line opens a block, whose breaks carry meaning (`.desc` renders `pre-wrap`).
const BLOCK_LINE_RE = /^(?:\s+\S|[-*+] |\d+[.)] |>|#{1,6}(?:[ \t]|$)|\||`{3}|~{3})/u

function flowParagraphs(text) {
  // A line of only spaces is a blank one, which parts two paragraphs.
  return text.replaceAll(/^[ \t]+$/gmu, '').split(/(\n{2,})/u).map((chunk) => {
    if (/^\n+$/u.test(chunk)) return chunk
    const lines = chunk.split('\n')
    if (lines.some((l) => BLOCK_LINE_RE.test(l) || HRULE_RE.test(l))) return chunk
    return lines.map((l) => l.trim()).filter(Boolean).join(' ')
  }).join('')
}

// The newlines on a side a fence abuts are kept, or the prose would weld onto it.
function flowRun(run, keepLead, keepTail) {
  const lead = keepLead ? /^\n*/u.exec(run)[0] : ''
  const body = run.slice(lead.length)
  const tail = keepTail ? /\n*$/u.exec(body)[0] : ''
  return lead + flowParagraphs(body.slice(0, body.length - tail.length)) + tail
}

// Fenced code is never reflowed: only the prose between fences is. CRLF
// (GitHub's web editor) is read as `\n`.
export function flowText(raw) {
  if (!raw) return raw
  const text = raw.replaceAll('\r\n', '\n')
  const ranges = fenceRanges(text)
  if (ranges.length === 0) return flowParagraphs(text)
  const parts = fenceSplit(text, ranges)
  return parts.map((part, i) => (i % 2 || !part ? part : flowRun(part, i > 0, i < parts.length - 1))).join('')
}

// ── Fenced code blocks ───────────────────────────────────────────────
// Prose strings and `{ lang, code }` blocks, paired as fenceRanges pairs. Newlines between a
// block and its prose go with the fences, or `pre-wrap` prints blank lines around every block.
const FENCE_LINE_RE = /^( *)(`{3,}|~{3,})(.*)$/u
const LANG_TAG_RE = /^[a-z0-9+#._-]{1,20}$/u

// A line may start left of its fence, so up to `n` spaces.
function shedIndent(line, n) {
  let i = 0
  while (i < n && line[i] === ' ') i++
  return line.slice(i)
}

function fencedBlock(raw) {
  const lines = raw.split('\n')
  const open = FENCE_LINE_RE.exec(lines[0])
  const marker = (open?.[2] ?? '```').slice(0, 3)
  const tag = (open?.[3] ?? '').trim().split(/\s+/u)[0].toLowerCase()
  // A block dangling at the end can end on a fence of the other kind.
  const close = lines.length > 1 ? FENCE_LINE_RE.exec(lines.at(-1)) : null
  const closed = Boolean(close?.[2].startsWith(marker))
  // Markdown sheds the opening fence's indent from every content line.
  const indent = open?.[1].length ?? 0
  const body = lines.slice(1, closed ? -1 : undefined)
  return {
    lang: LANG_TAG_RE.test(tag) ? tag : '',
    code: (indent > 0 ? body.map((l) => shedIndent(l, indent)) : body).join('\n'),
  }
}

export const trimNewlines = (text) => text.replace(/^\n+/u, '').replace(/\n+$/u, '')

export function codeBlockSegments(text) {
  const ranges = fenceRanges(text || '')
  if (ranges.length === 0) return [text]
  return fenceSplit(text, ranges).flatMap((part, i) => {
    if (i % 2) return [fencedBlock(part)]
    const prose = i > 0 ? trimNewlines(part) : part.replace(/\n+$/u, '')
    return prose ? [prose] : []
  })
}

// ── Lists ────────────────────────────────────────────────────────────
// Prose runs and `{ ordered, start, items }` lists, each item's marker and
// indent shed: a markdown body of its own that the renderer recurses into.
const LIST_ITEM_RE = /^( *)(?:[-*+]|(\d{1,9})[.)]) +(?=\S)/u
// `* * *` and `- - -` are rules, not one-item lists.
const HRULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/u

function leadingSpaces(line) { return /^ */u.exec(line)[0].length }

function fencedLines(src) {
  const ranges = fenceRanges(src)
  const lines = src.split('\n')
  const offsets = []
  let at = 0
  for (const line of lines) { offsets.push(at); at += line.length + 1 }
  const opens = new Set(ranges.map(([from]) => from))
  return { lines, inCode: (i) => inFence(ranges, offsets[i]), opensFence: (i) => opens.has(offsets[i]) }
}

export function listSegments(text) {
  const src = typeof text === 'string' ? text : ''
  if (!src) return [text]
  const { lines, inCode: fenced, opensFence } = fencedLines(src)
  // A fence may open on an item's own line (`1. ```sh`), which is still its marker's.
  const inCode = (i) => fenced(i) && !(opensFence(i) && LIST_ITEM_RE.test(lines[i]))
  const startsItem = (i) => !inCode(i)
    && !HRULE_RE.test(lines[i])
    && LIST_ITEM_RE.test(lines[i])

  const out = []
  let proseFrom = 0
  let i = 0
  const pushProse = (until) => {
    const run = trimNewlines(lines.slice(proseFrom, until).join('\n'))
    if (run.trim()) out.push(run)
  }

  while (i < lines.length) {
    if (!startsItem(i)) { i++; continue }
    pushProse(i)
    const first = LIST_ITEM_RE.exec(lines[i])
    const ordered = Boolean(first[2])
    const items = []
    // The column its continuation lines sit at, and its content with it shed.
    let item = null
    let afterBlank = false
    while (i < lines.length) {
      const line = lines[i]
      // Inside a fence nothing is structural: the snippet is item content.
      if (!inCode(i)) {
        if (!line.trim()) { item.lines.push(''); afterBlank = true; i++; continue }
        const indent = leadingSpaces(line)
        const marker = HRULE_RE.test(line) ? null : LIST_ITEM_RE.exec(line)
        // A marker left of the item's text column is the next item (or, from
        // bullets to numbers, another list); at or past it, it nests.
        if (marker && (!item || indent < item.column)) {
          if (Boolean(marker[2]) !== ordered) break
          if (item) items.push(trimBlankLines(item.lines))
          item = { column: marker[0].length, lines: [line.slice(marker[0].length)] }
          afterBlank = false
          i++
          continue
        }
        // Back at the margin after a blank line, the list is over; without one
        // it's a lazily wrapped item, unless a heading, rule or quote.
        if (indent < item.column && (afterBlank || HEADING_RE.test(line) || HRULE_RE.test(line) || QUOTE_LINE_RE.test(line))) break
      }
      item.lines.push(shedIndent(line, item.column))
      afterBlank = false
      i++
    }
    if (item) items.push(trimBlankLines(item.lines))
    out.push({ ordered, start: ordered ? Number(first[2]) : null, items })
    proseFrom = i
  }
  if (out.length === 0) return [text]
  pushProse(lines.length)
  return out
}

// ── Headings and rules ───────────────────────────────────────────────
// ATX headings (`{ level, text }`) and rules (`{ rule: true }`); setext
// headings stay text, so a `---` right under prose is its underline.
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(\S.*?)(?:[ \t]+#+)?[ \t]*$/u
const SETEXT_UNDERLINE_RE = /^ {0,3}-+[ \t]*$/u

export function lineBlockSegments(text) {
  const lines = text.split('\n')
  const out = []
  let from = 0
  const pushProse = (until) => {
    const run = lines.slice(from, until).join('\n').replaceAll(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/gu, '')
    if (run.trim()) out.push(run)
  }
  lines.forEach((line, i) => {
    const heading = HEADING_RE.exec(line)
    const rule = HRULE_RE.test(line) && (i === from || !lines[i - 1].trim() || !SETEXT_UNDERLINE_RE.test(line))
    if (!heading && !rule) return
    pushProse(i)
    out.push(heading ? { level: heading[1].length, text: heading[2] } : { rule: true })
    from = i + 1
  })
  if (out.length === 0) return [text]
  pushProse(lines.length)
  return out
}

// ── Block quotes and alerts ──────────────────────────────────────────
// Prose runs and `{ quote: true, alert, body }` quotes, `alert` GitHub's `[!NOTE]` etc. on the
// first line alone. `alerts: false` reads every quote as plain: GitHub draws alerts only at top level.
const QUOTE_LINE_RE = /^ {0,3}>/u
const QUOTE_MARKER_RE = /^ {0,3}> ?/u
const ALERT_MARKER_RE = /^[ \t]*\[!(note|tip|important|warning|caution)\][ \t]*$/iu
const FENCE_START_RE = /^ {0,3}(?:`{3}|~{3})/u
// One starred group with nothing after it to fail, so it never backtracks.
const NESTED_MARKERS_RE = /^(?: {0,3}> ?| *(?:[-*+]|\d{1,9}[.)])(?: +|$))*/u

// Past it the rest stays text, so a line of thousands of `>`s costs a few
// passes, not that deep a recursion.
export const NESTING_DEPTH = 16

const isLeafBlock = (line) => HEADING_RE.test(line) || HRULE_RE.test(line) || FENCE_START_RE.test(line)

// The fence the quote leaves open after `line` ('' for none): all the
// laziness rule needs; the body gets the full reading when rendered.
function fenceAfter(open, line) {
  const fence = FENCE_LINE_RE.exec(line)
  if (!fence) return open
  if (!open) return fence[2][0] === '`' && fence[3].includes('`') ? '' : fence[2]
  return fence[2][0] === open[0] && fence[2].length >= open.length && !fence[3].trim() ? '' : open
}

function trimBlankLines(lines) {
  let from = 0
  let to = lines.length
  while (from < to && !lines[from].trim()) from++
  while (to > from && !lines[to - 1].trim()) to--
  return lines.slice(from, to).join('\n')
}

export function quoteSegments(text, { alerts = true } = {}) {
  const src = typeof text === 'string' ? text : ''
  if (!/^ {0,3}>/mu.test(src)) return [text]
  const { lines, inCode } = fencedLines(src)
  const quoted = (i) => QUOTE_LINE_RE.test(lines[i]) && !inCode(i)

  const out = []
  let proseFrom = 0
  let i = 0
  while (i < lines.length) {
    if (!quoted(i)) { i++; continue }
    if (i > proseFrom) out.push(lines.slice(proseFrom, i).join('\n'))
    const body = []
    let fence = ''
    // Whether a lazy line can continue the last quoted line's paragraph.
    let paragraph = false
    for (; i < lines.length; i++) {
      const line = lines[i]
      if (quoted(i)) {
        const content = line.replace(QUOTE_MARKER_RE, '')
        const wasCode = fence !== ''
        fence = fenceAfter(fence, content)
        const own = content.replace(NESTED_MARKERS_RE, '')
        paragraph = !wasCode && !fence && own.trim() !== '' && !isLeafBlock(own)
        body.push(content)
      } else if (paragraph && line.trim() && !isLeafBlock(line) && !LIST_ITEM_RE.test(line)) {
        body.push(line)
      } else {
        break
      }
    }
    const marker = alerts ? ALERT_MARKER_RE.exec(body[0]) : null
    const under = marker ? trimBlankLines(body.slice(1)) : ''
    out.push({ quote: true, alert: under ? marker[1].toLowerCase() : null, body: under || trimBlankLines(body) })
    proseFrom = i
  }
  if (proseFrom < lines.length) out.push(lines.slice(proseFrom).join('\n'))
  return out
}

// For compact one-line surfaces.
export function unquotedText(text, depth = NESTING_DEPTH) {
  if (depth <= 0) return text
  return quoteSegments(text).map((seg) => (typeof seg === 'string' ? seg : unquotedText(seg.body, depth - 1))).join('\n')
}

// ── Line ranges ──────────────────────────────────────────────────────
// A finding's `line` may be a span (`20-30`); reversed ends are sorted
// rather than refused.
const LINE_RANGE_RE = /^(\d+)(?:\s*-\s*(\d+))?$/u

export function lineRange(line) {
  if (typeof line === 'number') {
    return Number.isFinite(line) && line >= 1 ? { start: Math.floor(line), end: Math.floor(line) } : null
  }
  const m = LINE_RANGE_RE.exec(String(line ?? '').trim())
  if (!m) return null
  const a = parseInt(m[1], 10)
  const b = m[2] === undefined ? a : parseInt(m[2], 10)
  if (!Number.isFinite(a) || a < 1 || !Number.isFinite(b) || b < 1) return null
  return { start: Math.min(a, b), end: Math.max(a, b) }
}

export function lineRangeLabel(range) {
  if (!range) return ''
  return range.start === range.end ? String(range.start) : `${range.start}-${range.end}`
}

// ── Source snippet ───────────────────────────────────────────────────
// A range object, a number, or a report's `20-30`.
function asRange(at) {
  if (at && typeof at === 'object') {
    const from = lineRange(at.start)
    if (!from) return null
    const to = lineRange(at.end) ?? from
    return { start: from.start, end: Math.max(from.start, to.end) }
  }
  return lineRange(at)
}

// The WHOLE range plus `radius` lines either side (the preview scrolls rather
// than cropping a long span), clamped to the file.
export function snippetWindow(content, at, radius = 4) {
  // `''.split('\n')` is `['']`: an empty file would preview one blank line.
  const lines = typeof content === 'string' && content !== '' ? content.split('\n') : []
  if (lines.length === 0) return { text: '', startLine: 1, lines: [] }
  const range = asRange(at)
  const cited = range && {
    start: Math.min(range.start, lines.length),
    end: Math.min(range.end, lines.length),
  }
  const start = cited ? Math.max(1, cited.start - radius) : 1
  const end = cited
    ? Math.min(lines.length, cited.end + radius)
    : Math.min(lines.length, radius * 2 + 1)
  const window = lines.slice(start - 1, end)
  return { text: window.join('\n'), startLine: start, lines: window }
}

// A row resolved against the wrong repo is a confident 404, so a repo has to
// earn it: the row's own URL or `repo`, the finding's own package, a loaded
// finding's or the bundle's knowledge of the package; else own source only.
export function evidenceUrl(row, f, repoFallback, index, shipped = null) {
  if (isHttpUrl(row?.url)) return row.url
  const file = row?.file
  if (typeof file !== 'string' || file === '') return null
  const main = f?.file ?? ''
  const repo = f?.repo?.github
  const auditedCommit = f?.auditedCommit
  const at = (fields) => findingUrl({ file, line: row?.line, ...fields }, repoFallback)

  if (index === 0 && file === main) {
    const sameLines = String(row?.line ?? '').trim() === String(f?.line ?? '').trim()
    return sameLines ? findingUrl(f, repoFallback) : at({ repo: f.repo, auditedCommit })
  }
  if (repoTarget(row?.repo).id) return at({ repo: row.repo })

  const pkg = nodePackageRoot(file)
  const rowPackage = packageStampKey(row?.package)
  const ownPackage = rowPackage === null ? pkg !== null && pkg === nodePackageRoot(main) : rowPackage === packageStampKey(f?.package)
  if (repo && ownPackage) return at({ repo: f.repo, auditedCommit })

  const install = pkg === null ? null : dependencyRepos.byRoot.get(installKey(f, pkg))
  const known = (rowPackage === null ? null : dependencyRepos.byPackage.get(rowPackage))
    ?? (install && (rowPackage === null || install.pkg === rowPackage) ? install.repo : null)
  if (known) return at({ repo: known })

  if (hasDependencyMarker(file)) {
    const inBundle = shipped?.(row)
    return inBundle ? at({ file: inBundle.file, repo: inBundle.repo }) : null
  }
  return repo && !hasDependencyMarker(main) ? at({ repo: f.repo, auditedCommit }) : at({ auditedCommit })
}

// `lineLinks` also links a note's line references and code-spans a row that
// links nowhere, or GitHub would read a dependency's `@scope` as a mention.
function evidenceRows(f, { spaced = false, link = row => row.url, lineLinks = false } = {}) {
  const rows = Array.isArray(f?.evidence) ? f.evidence : []
  if (rows.length === 0) return ''
  return rows.map((row, i) => {
    const label = locationLabel(row)
    const url = link(row, i)
    const lines = [`${i + 1}. ${url ? `[${label}](${url})` : lineLinks ? codeSpan(label) : label}`]
    const note = lineLinks ? linkLineRefs(evidenceNote(row), url) : evidenceNote(row)
    if (note) for (const noteLine of note.split('\n')) lines.push(`   ${noteLine}`)
    return lines.join('\n')
  }).join(spaced ? '\n\n' : '\n')
}

// With `repoFallback` every row links as the card's do; without, only links
// the report wrote, so the search haystack holds no URLs it didn't.
export function evidenceMarkdown(f, { repoFallback, shipped = null } = {}) {
  const linked = repoFallback !== undefined
  const link = linked ? (row, i) => evidenceUrl(row, f, repoFallback, i, shipped) : undefined
  const rows = evidenceRows(f, { link, lineLinks: linked })
  return rows ? `**Evidence:**\n${rows}` : ''
}

// A note's `(line 40)`, `(lines 40-50)`, `(L40-L50)` linked to those lines of
// the row's GitHub blob, outside fences and the constructs keptRanges finds.
const LINE_REF_RE = /\(\s*(?:lines?|L)\s*(\d+)(?:\s*(?:-|–|—|to)\s*L?(\d+))?\s*\)/giu
function linkLineRefs(note, url) {
  if (!note || !url || !GH_BLOB_RE.test(url) || !/\(\s*(?:lines?|L)\s*\d/iu.test(note)) return note
  const file = stripLineAnchor(url)
  const link = (prose) => {
    const kept = keptRanges(prose)
    return prose.replaceAll(LINE_REF_RE, (match, from, to, at) => {
      const range = inFence(kept, at) ? null : lineRange(to ? `${from}-${to}` : from)
      return range ? `([${match.slice(1, -1).trim()}](${file}${lineAnchor(range)}))` : match
    })
  }
  return fenceSplit(note, fenceRanges(note)).map((part, i) => (i % 2 ? part : link(part))).join('')
}

// Sorted disjoint ranges of code spans, links, autolinks and bare URLs. The
// note is untrusted, so the pass is linear: every "next `]`" is read off an
// index built once, never by rescanning.
function keptRanges(text) {
  const kept = []
  const runs = [...text.matchAll(/`+/gu)].map((m) => [m.index, m.index + m[0].length])
  const closer = []
  const lastOfLength = new Map()
  for (let r = runs.length - 1; r >= 0; r--) {
    const length = runs[r][1] - runs[r][0]
    closer[r] = lastOfLength.get(length)
    lastOfLength.set(length, r)
  }
  for (let r = 0; r < runs.length; r++) {
    if (closer[r] === undefined) continue
    kept.push([runs[r][0], runs[closer[r]][1]])
    r = closer[r]
  }
  const nextOf = (ch) => {
    const at = Array.from({ length: text.length + 1 }, () => Infinity)
    for (let i = text.length - 1; i >= 0; i--) at[i] = text[i] === ch ? i : at[i + 1]
    return at
  }
  const [newline, bracket, paren, angle] = ['\n', ']', ')', '>'].map(nextOf)
  const spans = kept.length
  let span = 0
  for (let i = 0; i < text.length; i++) {
    while (span < spans && kept[span][1] <= i) span++
    if (span < spans && kept[span][0] <= i) { i = kept[span][1] - 1; continue }
    let end = -1
    if (text[i] === '[' && bracket[i + 1] < newline[i]) {
      end = bracket[i + 1] + 1
      const tail = text[end] === '(' ? paren[end] : text[end] === '[' ? bracket[end + 1] : Infinity
      if (tail < newline[end]) end = tail + 1
    } else if (text[i] === '<' && angle[i + 1] < newline[i]) {
      end = angle[i + 1] + 1
    } else if ((text[i] === 'h' || text[i] === 'H') && /^https?:\/\//iu.test(text.slice(i, i + 8)) && !/\w/u.test(text[i - 1] ?? '')) {
      end = i
      while (end < text.length && !/\s/u.test(text[end])) end++
    }
    if (end > i) {
      kept.push([i, end])
      i = end - 1
    }
  }
  kept.sort((a, b) => a[0] - b[0])
  const merged = []
  for (const [from, to] of kept) {
    const last = merged.at(-1)
    if (last && from < last[1]) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  return merged
}

// Null unless the target is a well-formed http(s) URL: a `javascript:` href
// stays text.
export function markdownLinkToken(raw) {
  const m = /^\[([^\]]+)\]\(([^)\s]+)\)$/u.exec(raw)
  if (!m || !isHttpUrl(m[2])) return null
  return { label: unescapeMd(m[1].trim()) || m[2], url: m[2] }
}

// `nothing` for a non-numeric line (some importers stub it as '?').
export function lineLink(f, repoFallback) {
  const lineNum = parseInt(f?.line, 10)
  if (!Number.isFinite(lineNum)) return nothing
  return externalLink(findingUrl(f, repoFallback), `line ${lineNum}`)
}

export function commitUrl(githubRepo, hash) {
  const base = repoBaseUrl(githubRepo)
  return base && hash ? `${base}/commit/${hash}` : null
}

const HANDOFF_SECTIONS = [
  ['Impact', 'impact'],
  ['Reproduction', 'reproduction'],
  ['Recommendation', 'recommendation'],
  ['Confidence reason', 'confidenceReason'],
  ['Revalidation verdict', 'revalidateVerdict'],
  ['Revalidation recommendation', 'revalidateRecommendation'],
]

// The finding as a markdown document, for the copy button and Claude handoff.
export function handoffBlock(f, repo) {
  const meta = []
  if (repo) meta.push(`Repo: ${repo}`)
  const location = locationLabel(f)
  if (location) meta.push(`Location: ${location}`)
  if (f?.confidence != null) meta.push(`Confidence: ${f.confidence}/10`)
  const revalidate = revalidateKind(f)
  if (revalidate) meta.push(`Revalidation: ${revalidate}`)

  const blocks = []
  if (meta.length > 0) blocks.push(meta.join('\n'))
  const { title, body } = splitDescription(f)
  if (title) blocks.push(`# ${title}`)
  if (body) blocks.push(body.trim())
  const evidence = evidenceRows(f, { spaced: true })
  if (evidence) blocks.push(`# Evidence\n\n${evidence}`)
  for (const [heading, field] of HANDOFF_SECTIONS) {
    if (!revalidationOn && field.startsWith('revalidate')) continue
    const value = stripExportMarker(f?.[field], f)?.trim()
    if (value) blocks.push(`# ${heading}\n\n${value}`)
  }
  return blocks.join('\n\n')
}

// Null when `repo` isn't on github.com, so the caller hides the button.
export function githubIssueUrl(repo, { title, body, labels = [] } = {}) {
  const base = repoBaseUrl(repo)
  if (!base) return null
  try { if (new URL(base).host.toLowerCase() !== 'github.com') return null } catch { return null }
  const params = new URLSearchParams()
  if (title) params.set('title', title)
  if (body) params.set('body', body)
  if (labels.length > 0) params.set('labels', labels.join(','))
  const qs = params.toString()
  return qs ? `${base}/issues/new?${qs}` : `${base}/issues/new`
}

// ── Comment references ───────────────────────────────────────────────
// Only strictly validated GitHub refs and self-links become links, so none 404s or leaves
// github.com. ASCII cases, not `/iu`: Unicode case-folding pulls homoglyphs (U+017F ſ) into `[a-z]`.

// Login: alphanumerics and single inner hyphens (≤39, checked apart).
const GH_OWNER_RE = /^[a-zA-Z\d](?:-?[a-zA-Z\d])*$/u
// Repo: [A-Za-z0-9._-], not `.` / `..` (≤100, checked apart).
const GH_REPO_RE = /^[a-zA-Z\d._-]+$/u
// Issue / PR number: no leading zero, ≤10 digits.
const GH_NUM_RE = /^[1-9]\d{0,9}$/u
const GH_SHA_RE = /^[a-fA-F\d]{7,40}$/u
// A kept fragment: GitHub's own anchor ids (`#issuecomment-123`, `#L42`).
const GH_ANCHOR_RE = /^#[\w-]+$/u
// Lower-case as GitHub renders it (and as the round-trip needs).
const GH_GHSA_RE = /^GHSA(?:-[0-9a-z]{4}){3}$/u

function isValidOwner(s) { return s.length <= 39 && GH_OWNER_RE.test(s) }
function isValidRepo(s) { return s.length <= 100 && s !== '.' && s !== '..' && GH_REPO_RE.test(s) }

function githubRefToken(candidate) {
  let u
  try { u = new URL(candidate) } catch { return null }
  // Only a candidate already in canonical form: `new URL` normalizes its
  // input, which could round a look-alike up into a passing ref.
  if (u.href !== candidate) return null
  // https, exact host, no credentials or port (`github.com@evil`).
  if (u.protocol !== 'https:') return null
  if (u.hostname.toLowerCase() !== 'github.com') return null
  if (u.port || u.username || u.password) return null
  const parts = u.pathname.split('/')
  if (parts.at(-1) === '') parts.pop()

  // Advisories label as the bare (globally unique) GHSA id.
  if (parts.length === 3 && parts[1] === 'advisories') {
    const id = parts[2]
    return GH_GHSA_RE.test(id) ? { url: `https://github.com/advisories/${id}`, label: id } : null
  }
  if (parts.length === 6 && parts[3] === 'security' && parts[4] === 'advisories') {
    const [, owner, repo, , , id] = parts
    if (!isValidOwner(owner) || !isValidRepo(repo) || !GH_GHSA_RE.test(id)) return null
    return { url: `https://github.com/${owner}/${repo}/security/advisories/${id}`, label: id }
  }

  // Exactly /<owner>/<repo>/<kind>/<id>: `/pull/42/files` is not linked.
  if (parts.length !== 5) return null
  const [, owner, repo, kind, id] = parts
  if (!isValidOwner(owner) || !isValidRepo(repo)) return null
  const ref = kind === 'commit' ? GH_SHA_RE.test(id) && `@${id.slice(0, 7)}`
    : (kind === 'issues' || kind === 'pull') && GH_NUM_RE.test(id) && `#${id}`
  if (!ref) return null
  // Rebuilt from the validated parts, the query dropped.
  const hash = GH_ANCHOR_RE.test(u.hash) ? u.hash : ''
  return { url: `https://github.com/${owner}/${repo}/${kind}/${id}${hash}`, label: `${owner}/${repo}${ref}` }
}

// Lower-case ASCII only, as above.
const FINDING_UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u

// A uuid's first group, or the first eight characters of a Codex id, else null.
export function shortFindingId(id) {
  if (typeof id !== 'string') return null
  const display = displayFindingId(id)
  return display !== id || FINDING_UUID_RE.test(id) ? display.slice(0, 8) : null
}

// Codex ids are URLs; labels drop the prefix, lookups keep the original id.
export function displayFindingId(id) {
  const value = String(id)
  const prefix = 'https://chatgpt.com/codex/cloud/security/findings/'
  return value.startsWith(prefix) ? value.slice(prefix.length) : value
}

// Local navigation is by fragment; managed keeps the destination path.
function selfRefToken(candidate, managed) {
  const found = parseFindingUrl(candidate, { managed })
  if (!found) return null
  const short = shortFindingId(found.id)
  return { url: managed ? found.path : `#${found.fragment}`, label: short ? `finding ${short}` : 'finding', self: true }
}

// `:` and `@` stay in, so credential / port look-alikes reach the validator.
const URL_SCAN_RE = /https?:\/\/[^\s<>"'`(){}[\]|\\^]+/giu
// An end-scan, not a `/[…]+$/` regex, which backtracks quadratically over a
// long run (ReDoS on untrusted comment text).
const TRAILING_PUNCT = new Set([')', '.', ',', '!', '?', ';', ':', "'", '"', '*', ']', '}', '>'])

function trimTrailingPunct(s) {
  let end = s.length
  while (end > 0 && TRAILING_PUNCT.has(s[end - 1])) end--
  return s.slice(0, end)
}

// Plain strings and `{ url, label, self? }` tokens; `[]` for empty or non-string.
export function parseCommentRefs(text, { managed = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) return []
  const segments = []
  let lastIndex = 0
  URL_SCAN_RE.lastIndex = 0
  let m
  while ((m = URL_SCAN_RE.exec(text)) !== null) {
    const trimmed = trimTrailingPunct(m[0])
    const token = trimmed ? (githubRefToken(trimmed) ?? selfRefToken(trimmed, managed)) : null
    if (!token) continue
    if (m.index > lastIndex) segments.push(text.slice(lastIndex, m.index))
    segments.push(token)
    lastIndex = m.index + trimmed.length
    URL_SCAN_RE.lastIndex = lastIndex
  }
  if (lastIndex < text.length) segments.push(text.slice(lastIndex))
  return segments
}
