// What a file's code can do beyond itself, as risk reads it
// (risk/files/runs-code.js): its tags and their tooltips.
import { html, nothing } from 'lit'
import { RUNS_CODE } from '../../risk/files/runs-code.js'
import { NPM_MAX_FOUND } from '../../risk/files/script.js'
import { fileRiskOf } from './file-risk.js'

export { npmRunsCodeKinds } from '../../risk/files/runs-code.js'

export const npmFileRunsCode = (details, path) => fileRiskOf(details, path).runsCode

// The first five lines and how many more; `+` where risk stopped counting at
// NPM_MAX_FOUND (`more`, for several kinds' lines together).
export const linesNote = (lines, more = lines.length >= NPM_MAX_FOUND) => lines.length === 1 ? `line ${lines[0]}`
  : `lines ${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ` and ${(lines.length - 5).toLocaleString('en')}${more ? '+' : ''} more` : ''}`

// `eval (line 3), Function (line 5, new)`: a kind by its own name where that
// is code, else by its tag, kinds sharing one merged (`shell (line 4)`).
const CODE_NAME = /^[\w$.]+$/u
export const npmRunsCodeSaid = (found, added = null) => [...Map.groupBy([...found], ([kind]) => {
  const { name, tag } = RUNS_CODE.get(kind)
  return name && CODE_NAME.test(name) ? name : tag
})].map(([said, kinds]) => {
  const lines = [...new Set(kinds.flatMap(([, of]) => of))].toSorted((a, b) => a - b)
  return `${said} (${linesNote(lines, kinds.some(([, of]) => of.length >= NPM_MAX_FOUND))}${kinds.some(([kind]) => added?.has(kind)) ? ', new' : ''})`
}).join(', ')

// A tag's attributes opening `path` in the code viewer, only where
// `lineLists` hold exactly one line.
export const opensAt = (path, lineLists) => {
  const lines = new Set(path === undefined ? [] : lineLists.flat())
  const [line] = lines
  return lines.size === 1 && line !== undefined ? { path, line } : { path: nothing, line: nothing }
}

// `.npmrc, .ssh or .aws (line 2), NPM_TOKEN or GITHUB_TOKEN (line 7, new)`.
export const npmCredentialsSaid = (found, added = null) => [...found].map(([kind, lines]) =>
  `${RUNS_CODE.get(kind).name} (${linesNote(lines)}${added?.has(kind) ? ', new' : ''})`).join(', ')

// One tag per group of kinds sharing it. `was`: the kinds the compared
// version's file held (null for none, undefined when not comparing), new ones
// noted; with `path`, a tag on one line opens the file there.
export function npmRunsCodeTags(found, was, path) {
  if (!found) return nothing
  return [...Map.groupBy(found, ([kind]) => RUNS_CODE.get(kind).tag)].map(([tag, kinds]) => {
    const { note, mark } = RUNS_CODE.get(kinds[0][0])
    const rows = kinds.map(([kind, lines]) => [RUNS_CODE.get(kind).name, linesNote(lines)])
    const added = was === undefined ? [] : kinds.filter(([kind]) => !was?.has(kind)).map(([kind]) => RUNS_CODE.get(kind).name)
    const notice = added.length === 0 ? null : added.length === kinds.length ? 'New in this version' : `New in this version: ${added.join(', ')}`
    const at = opensAt(path, kinds.map(([, lines]) => lines))
    return html`<span data-bundle-view-source=${at.path} data-bundle-view-line=${at.line}
      class=${`npm-runs-code${mark ? ` is-${mark}` : ''}`} data-tooltip=${[`${note}: ${rows.map(row => row.join(', ')).join('; ')}`, notice].filter(Boolean).join(' · ')}
      .tooltipContent=${html`<div class="compare-tip">
        <div class="compare-tip-head">${note}</div>
        <div class="compare-tip-rows is-files">${rows.map(([name, lines]) => html`<span class="compare-tip-path">${name}</span><span class="compare-tip-said">${lines}</span>`)}</div>
        ${notice ? html`<div class="compare-tip-notice">${notice}</div>` : nothing}
      </div>`}>${tag}</span>`
  })
}
