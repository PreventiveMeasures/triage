import { unpackTeamReport } from '../common/managed/finding-values.js'

// A team reports response's body as its reader reads it
// (client/managed/session.js): its reports as objects again, their values in
// place, without the `values` and `keys` they were sent with.
export function readTeamResponse(body) {
  if (!Array.isArray(body?.reports)) return body
  const { values: _values, keys: _keys, ...rest } = body
  return { ...rest, reports: body.reports.map(report => unpackTeamReport(structuredClone(report), body)) }
}
