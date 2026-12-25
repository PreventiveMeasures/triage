// Triage and comments are stored under the place their report sits in
// (server-managed/annotation-scope.ts): what a store call that names a finding
// directly passes, and reads back as a row's findingId.
import { annotationKey, locationScope, unassignedScope } from '../server-managed/annotation-scope.ts'

// A finding's key in a repository directory.
export const at = (repoId, findingId, directory = '') => annotationKey(locationScope(repoId, directory), findingId)

// A finding's key on a report that sits in no repository.
export const onReport = (reportId, findingId) => annotationKey(unassignedScope(reportId), findingId)

// The places themselves, as the import catalog names each report's.
export const placeAt = (repoId, directory = '') => locationScope(repoId, directory)
export const placeOn = reportId => unassignedScope(reportId)
