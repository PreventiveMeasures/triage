// A listed file's flags, `{ name, severity }` each, ranked most severe first
// as risk ranks its stamps.
import { SEVERITIES } from '../../risk/files/stamps.js'

const rank = ({ severity }) => SEVERITIES.indexOf(severity)
const byNames = (a, b) => a.reduce((found, flag, i) => found || flag.name.localeCompare(b[i].name), 0)

// By most severe flag, then most flags, then flag names, then path; files
// without flags last, by path.
export function byFlags(rows, flagsOf, pathOf) {
  return rows.map(row => ({ row, path: pathOf(row), flags: flagsOf(row).toSorted((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)) }))
    .toSorted((a, b) => {
      const flagged = (b.flags.length > 0) - (a.flags.length > 0)
      if (flagged !== 0 || a.flags.length === 0) return flagged || a.path.localeCompare(b.path)
      return rank(a.flags[0]) - rank(b.flags[0]) || b.flags.length - a.flags.length
        || byNames(a.flags, b.flags) || a.path.localeCompare(b.path)
    })
    .map(({ row }) => row)
}
