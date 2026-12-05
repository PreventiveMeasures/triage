// Links as stampSecurityGroups reads them. A star per link is enough for
// transitive propagation, without a quadratic expansion for large links.
// `add` extends the lookup mid-stamp: rows found can carry links of their own.
export function securityLinks(links = []) {
  const edges = new Map()
  const connect = (a, b) => {
    if (!edges.has(a)) edges.set(a, new Set())
    edges.get(a).add(b)
  }
  const add = (ids) => {
    for (const id of ids.slice(1)) { connect(ids[0], id); connect(id, ids[0]) }
  }
  for (const ids of links) add(ids)
  return { add, linkedIds: (id) => edges.get(id) ?? [] }
}

// An App finding and the source findings it revalidated (named by ID) are one
// issue for security too: hiding one side alone would orphan the other. Only
// App findings, as the view ignores inputs on any other finding.
export function revalidationLinks(findings) {
  const links = []
  for (const finding of findings) {
    const inputs = finding?.revalidateInputs
    if (finding?.isApp !== true || typeof finding.id !== 'string' || !Array.isArray(inputs)) continue
    links.push([finding.id, ...inputs.filter((id) => typeof id === 'string' && id !== '')])
  }
  return links
}
