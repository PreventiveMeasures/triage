import { ToolbarControl, boundSelect } from './toolbar-control.js'
import { state } from '#client/index.js'

class FindingsSort extends ToolbarControl {
  static properties = {
    showFile:       { type: Boolean, attribute: 'show-file' },
    showConfidence: { type: Boolean, attribute: 'show-confidence' },
    showPriority:   { type: Boolean, attribute: 'show-priority' },
  }

  constructor() {
    super()
    this.showFile = false
    this.showConfidence = false
    this.showPriority = false
  }

  render() {
    return boundSelect('sort-select', 'Sort findings', state.sortBy, [
      ['severity', 'Severity ↓'],
      ...this.showFile ? [['file', 'File ↑']] : [],
      ...this.showConfidence ? [['confidence-desc', 'Confidence ↓'], ['confidence-asc', 'Confidence ↑']] : [],
      ...this.showPriority ? [['priority-desc', 'Priority ↓'], ['priority-asc', 'Priority ↑']] : [],
    ], (value) => this.emit('sort-change', { kind: 'findings', value }))
  }
}

customElements.define('findings-sort', FindingsSort)
