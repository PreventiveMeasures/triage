// `<entity-sort>`: the Packages and Repositories toolbars' sort dropdown.
import { state } from '#client/index.js'
import { KindControl, boundSelect } from './toolbar-control.js'

const OPTIONS = [
  ['findings-desc', 'Findings ↓'],
  ['files-desc',    'Files ↓'],
  ['reports-desc',  'Reports ↓'],
  ['name-asc',      'Name A→Z'],
]

class EntitySort extends KindControl {
  static kinds = {
    packages:     { stateKey: 'packagesSortBy',     label: 'Sort packages' },
    repositories: { stateKey: 'repositoriesSortBy', label: 'Sort repositories' },
  }

  draw({ stateKey, label }) {
    return boundSelect('packages-sort', label, state[stateKey], OPTIONS, (value) => this.emit('sort-change', { kind: this.kind, value }))
  }
}

customElements.define('entity-sort', EntitySort)
