// The Treemap of a directory too large to open: its files' sizes as its
// commit's tree lists them, drawn as an opened directory's are with none of
// their text read. The last KEPT_TREES read are kept for the session.
import { LitElement, html, nothing } from 'lit'
import { fetchRepositoryTree } from './client-managed.js'
import { readingBody, sessionKept, shownElements } from './activity-reads.js'
import { grouped } from './count.js'
import { readKept, trimKept } from './kept-entries.js'
import './bundle-treemap.js'

const KEPT_TREES = 4
const sessionTrees = sessionKept(new Map())
const { Shown, repaint } = shownElements(LitElement)

// 'loading', then 'ready' with the `details` the Treemap draws and whether
// the listing was `cut`, or 'error'.
function treeRead({ repoId, commit, path }) {
  const key = `${repoId}\0${commit}\0${path}`
  const trees = sessionTrees()
  const held = readKept(trees, key)
  if (held) return held
  const loading = { key, status: 'loading' }
  trees.set(key, loading)
  fetchRepositoryTree(repoId, path, commit).then(answer => {
    if (answer?.files === null) throw new Error('GitHub has no files at this commit.')
    if (!Array.isArray(answer?.files) || !Array.isArray(answer.sizes) || answer.sizes.length !== answer.files.length) throw new Error('The server answered with no files.')
    const fileSizes = new Map(answer.files.map((file, at) => [file, Number.isSafeInteger(answer.sizes[at]) && answer.sizes[at] > 0 ? answer.sizes[at] : 0]))
    if (trees.get(key) === loading) {
      trees.set(key, { key, status: 'ready', cut: answer.cut === true,
        details: { integrity: `tree\0${key}`, kind: 'tree', metadataOnly: true, listedOnly: true, fileSizes } })
    }
    return null
  }).catch(err => {
    if (trees.get(key) !== loading) return
    if (err?.name === 'AbortError') trees.delete(key)
    else trees.set(key, { key, status: 'error', error: err?.message || 'Its files could not be read.' })
  }).finally(() => {
    trimKept(trees, KEPT_TREES, read => read.status === 'loading')
    repaint()
  })
  return loading
}

class RepositoryTreemap extends Shown {
  render() {
    if (!this.repository?.commit) return nothing
    const entry = treeRead(this.repository)
    if (entry.status !== 'ready') return readingBody(entry, 'Reading its files…', () => { sessionTrees().delete(entry.key); repaint() })
    return html`${entry.cut ? html`<p class="history-note">Only the ${grouped(entry.details.fileSizes.size)} files nearest its root are drawn.</p>` : nothing}
      <bundle-treemap .details=${entry.details}></bundle-treemap>`
  }
}

customElements.define('repository-treemap', RepositoryTreemap)
