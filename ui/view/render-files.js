import { html, nothing } from 'lit'
import { bundlesForFileHash, state } from '#client/index.js'
import { SEVERITIES, formatBytes } from './format.js'
import { totalFindings, treeAnchor } from './file-counts.js'

// A file's Code button, opening the first bundle holding a file of this hash (the hash index
// fills lazily as bundles parse) through the finding card's `data-finding-code-*` handler.
function fileCodeButton(fileHash) {
  if (!fileHash) return nothing
  const match = bundlesForFileHash(fileHash)[0]
  if (!match) return nothing
  return html`<button
    type="button"
    class="tree-code-btn"
    data-finding-code-bundle=${match.integrity}
    data-finding-code-file=${match.file}
    data-tooltip=${`Open ${match.file} in bundle source viewer`}
  >Code</button>`
}

// The Files tab: `table`, a row per file opening a details panel, or `list`, every file a
// card with those details inline.
export function renderTreeView(treeData, findingCounts) {
  const { allFiles, lowerFiles, importedBy } = treeIndex(treeData)

  const search = state.filesSearch.trim().toLowerCase()
  const files = search
    ? allFiles.filter((f, i) => lowerFiles[i].includes(search))
    : allFiles

  const linkOrText = (target) => treeData[target]
    ? html`<a href=${`#${treeAnchor(target)}`}><span class="name">${target}</span></a>`
    : html`<span class="name">${target}</span>`

  const sevChips = (file) => {
    const counts = findingCounts.get(file)
    if (!counts) return null
    const present = SEVERITIES.filter((s) => (counts[s] ?? 0) > 0)
    if (present.length === 0) return null
    return html`<span class="tree-count-chips">
      ${present.map((s) => html`<span class=${`tree-count-chip ${s}`}>${counts[s]} ${s.replaceAll('_', ' ')}</span>`)}
    </span>`
  }

  const empty = files.length === 0 ? html`<div class="tree-table-empty">No files match the search.</div>` : nothing
  const toolbar = html`<div class="tree-toolbar">
    <view-mode-buttons modes="table,list" kind="files"></view-mode-buttons>
    <div class="search-row">
      <toolbar-search kind="files"></toolbar-search>
      <span class="result-count">${files.length} of ${allFiles.length}</span>
    </div>
  </div>`

  if (state.filesViewMode === 'table') {
    // A search hiding the selected file closes its panel.
    const selected = state.filesSelectedFile && Object.hasOwn(treeData, state.filesSelectedFile)
      && (!search || state.filesSelectedFile.toLowerCase().includes(search))
      ? state.filesSelectedFile
      : null
    return html`<div class=${selected ? 'tree-view tree-view-table with-details' : 'tree-view tree-view-table'}>
      ${toolbar}
      <div class=${selected ? 'tree-table-layout open' : 'tree-table-layout'}>
        <div class="tree-table-list">
          ${empty}
          ${files.map((file) => {
            const issues = totalFindings(findingCounts.get(file))
            const isSel = file === selected
            const sizeLabel = formatBytes(treeData[file].size)
            // Enter / Space click it (key-click.js).
            return html`<div
              class=${`tree-table-row${isSel ? ' selected' : ''}${issues === 0 ? ' clean' : ''}`}
              data-tree-select=${file}
              role="button"
              tabindex="0"
              aria-expanded=${isSel ? 'true' : 'false'}
            >
              <span class="tree-table-name" data-tooltip-truncated data-tooltip=${file}>${file}</span>
              ${sevChips(file) ?? html`<span class="tree-table-clean-marker">—</span>`}
              ${sizeLabel ? html`<span class="tree-table-size">${sizeLabel}</span>` : nothing}
            </div>`
          })}
        </div>
        ${selected ? html`<aside class="tree-table-details" id="tree-table-details">
          <header class="tree-table-details-bar">
            <span class="tree-table-details-label">Details</span>
            <button type="button" class="tree-table-details-close" data-tree-deselect aria-label="Close details">×</button>
          </header>
          <div class="tree-table-details-body">
            ${renderFileDetails(treeData[selected], selected, importedBy.get(selected) ?? [], linkOrText)}
          </div>
        </aside>` : nothing}
      </div>
    </div>`
  }

  return html`<div class="tree-view">
    ${toolbar}
    ${empty}
    ${files.map((file) => {
      const entry = treeData[file]
      const incoming = importedBy.get(file) ?? []
      const sizeLabel = formatBytes(entry.size)
      return html`<section class="tree-file" id=${treeAnchor(file)}>
        <div class="tree-file-header">
          <span class="name">${file}</span>
          ${sevChips(file)}
          ${sizeLabel ? html`<span class="tree-file-size">${sizeLabel}</span>` : nothing}
          ${fileCodeButton(entry.fileHash)}
        </div>
        ${fileSections(entry, incoming, linkOrText)}
      </section>`
    })}
  </div>`
}

// The tree's files sorted, case-folded, and who imports each, kept for the tree: the tab
// draws on every keystroke of its search, and the merged tree stays the same map until the
// loaded reports change (file-counts.js mergeReportsTree).
let lastIndex = { treeData: null, allFiles: [], lowerFiles: [], importedBy: new Map() }
function treeIndex(treeData) {
  if (lastIndex.treeData === treeData) return lastIndex
  const allFiles = Object.keys(treeData).toSorted()
  const importedBy = new Map()
  for (const f of allFiles) {
    for (const imp of (treeData[f].imports ?? [])) {
      const arr = importedBy.get(imp) ?? []
      arr.push(f)
      importedBy.set(imp, arr)
    }
  }
  lastIndex = { treeData, allFiles, lowerFiles: allFiles.map((f) => f.toLowerCase()), importedBy }
  return lastIndex
}

function fileSections(entry, incoming, linkOrText) {
  const sections = [['imports', entry.imports, linkOrText], ['imported by', incoming, linkOrText],
    ['exports', entry.exports, (ex) => html`<span class="name">${ex}</span>`]]
  return html`${(entry.fileHash || entry.treeHash) ? html`<div class="tree-hashes hashes">
      ${entry.fileHash ? html`<div class="tree-hash">file: ${entry.fileHash}</div>` : nothing}
      ${entry.treeHash ? html`<div class="tree-hash">tree: ${entry.treeHash}</div>` : nothing}
    </div>` : nothing}${sections.map(([label, items, item]) => html`
    ${items?.length > 0 ? html`<div class="tree-section">
      <span class="tree-section-label">${label}</span>
      <ul>${items.map((x) => html`<li>${item(x)}</li>`)}</ul>
    </div>` : nothing}`)}`
}

function renderFileDetails(entry, file, incoming, linkOrText) {
  const sizeLabel = formatBytes(entry.size)
  return html`
    <div class="tree-detail-name">
      <span class="name">${file}</span>
      ${sizeLabel ? html`<span class="tree-detail-size">${sizeLabel}</span>` : nothing}
      ${fileCodeButton(entry.fileHash)}
    </div>
    ${fileSections(entry, incoming, linkOrText)}
  `
}
