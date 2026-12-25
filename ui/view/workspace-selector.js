import { SearchableSelector } from './searchable-selector.js'

class WorkspaceSelector extends SearchableSelector {
  static nouns = ['workspace', 'workspaces']
}

if (!customElements.get('workspace-selector')) customElements.define('workspace-selector', WorkspaceSelector)
