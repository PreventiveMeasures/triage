import { isHttpUrl } from '@preventive/report'

// The link of the advisory a finding's issue is on, which the issue opens on
// in place of the finding's source (`Advisory: <url>`, ui/view/issue-draft.js);
// null for a finding on none.
export function issueAdvisoryUrl(finding) {
  const url = finding?.advisory?.url
  return isHttpUrl(url) ? url : null
}

// The labels a finding's new issue asks for, each a list of names of which
// it gets the first its repository has: `deepview`; `security` for a
// security finding; `dependencies`, else `deps`, for one on an advisory;
// then each of `configured` (GITHUB_NEW_ISSUE_LABELS, comma-separated).
// Names are trimmed, empty ones dropped, and a label asked for again, in any
// case, asked for once. Shared by GitHub's prefilled form and managed API
// issue creation (server-managed/github-issues.ts).
export function issueLabelChoices(finding, configured = '') {
  const seen = new Set()
  return [['deepview'], ...(finding?.isSecurity === true ? [['security']] : []),
    ...(issueAdvisoryUrl(finding) ? [['dependencies', 'deps']] : []), ...configured.split(',').map(name => [name])]
    .map(names => names.map(name => name.trim()).filter(Boolean))
    .filter(names => {
      const key = names.join('\0').toLowerCase()
      if (names.length === 0 || seen.has(key)) return false
      seen.add(key)
      return true
    })
}

// Every name those ask for, once, for GitHub's prefilled form, which sets
// only the labels the repository has: unable to tell which, it is handed
// both `dependencies` and `deps`.
export function newIssueLabels(finding, configured = '') {
  const seen = new Set()
  return issueLabelChoices(finding, configured).flat().filter(name => {
    const key = name.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
