import { inheritReportMeta, isAppFinding } from '@preventive/report'
import { dropForeignRepo } from '../common/finding-repo.js'

// A copy of a report's finding with what it is shown by: the report's name,
// the `repo` its links resolve against (`{ github, directory, commit }`), the
// run's meta, its producer and whether it is on the app.
export function stampReportFinding(finding, data, reportName, repo) {
  const stamped = {
    ...dropForeignRepo(finding, repo.github),
    _reportName: reportName,
    _repoFallback: repo.github,
    _repoDirectory: repo.directory,
    _repoCommit: repo.commit,
    _bundleHashes: data.bundleHashes ?? [],
    // The PRODUCER (null for DeepView's own dump): a re-imported export
    // stamps it per finding.
    _source: finding.source ?? data.source ?? null,
  }
  inheritReportMeta(stamped, data)
  stamped._analyzer = stamped._source ?? stamped.type ?? null
  // The card's tab strip splits on it.
  if (!('isApp' in stamped)) stamped.isApp = isAppFinding(stamped, stamped._source)
  return stamped
}
