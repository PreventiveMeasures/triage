import { SearchableSelector } from './searchable-selector.js'
import { repositoryChoices } from './repository-options.js'

// Shared by Findings and Manage. Values stay opaque: numeric managed IDs,
// local repository URLs, and the no-repository sentinel all round-trip intact.
class RepositorySelector extends SearchableSelector {
  static nouns = ['repository', 'repositories']
  get facetLabel() { return 'Filter by organization' }
  get allFacetsLabel() { return 'All organizations' }
  choices() { return repositoryChoices(this.options, this._query, this._facet) }
}

// Both entry points can load this stateless component in the same document.
if (!customElements.get('repository-selector')) customElements.define('repository-selector', RepositorySelector)
