// Compare's own bundle (ui/compare.js): Compare, npm Review, pull request
// review and My reviews load it on first open rather than with view.js.
import { lazyTemplate } from './lazy-template.js'

export const withCompare = lazyTemplate('./compare.js')
