// View preferences shared by every comparison, Compare's and Review's; kept
// in memory only, so they reset on page reload.
export const prefs = { layout: 'unified', ignoreWhitespace: false, ignoreRenames: false, ignoreTypes: false }

// How a review's diff is drawn, as its route names it (common/managed/routes.js); each key only where it is on.
export const reviewView = state => ({
  ...prefs.ignoreWhitespace ? { hideWhitespace: true } : {},
  ...prefs.ignoreTypes ? { hideTypes: true } : {},
  ...state.bundleSourcePretty ? { pretty: state.bundleSourcePretty } : {},
})
