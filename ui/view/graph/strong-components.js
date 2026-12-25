// `links` (id → ids) split into its strongly connected components by Kosaraju's
// algorithm, without recursion: `groups` their ids, `componentOf` each id's index in it.
export function stronglyConnected(ids, links) {
  const known = new Set(ids), reverse = new Map(ids.map((id) => [id, []]))
  for (const [from, targets] of links) {
    for (const to of targets) if (known.has(from) && known.has(to)) reverse.get(to).push(from)
  }
  const finish = [], seen = new Set()
  for (const start of ids) {
    if (seen.has(start)) continue
    seen.add(start)
    const stack = [[start, (links.get(start) ?? [])[Symbol.iterator]()]]
    while (stack.length > 0) {
      const [id, iter] = stack.at(-1), next = iter.next()
      if (next.done) { finish.push(id); stack.pop(); continue }
      if (known.has(next.value) && !seen.has(next.value)) {
        seen.add(next.value)
        stack.push([next.value, (links.get(next.value) ?? [])[Symbol.iterator]()])
      }
    }
  }
  const componentOf = new Map(), groups = []
  for (const start of finish.toReversed()) {
    if (componentOf.has(start)) continue
    const group = [], index = groups.length, stack = [start]
    componentOf.set(start, index)
    while (stack.length > 0) {
      const id = stack.pop()
      group.push(id)
      for (const next of reverse.get(id)) {
        if (!componentOf.has(next)) { componentOf.set(next, index); stack.push(next) }
      }
    }
    groups.push(group.toSorted())
  }
  return { groups, componentOf }
}

// `links` (id → ids, every id among `ids`) condensed into its strongly
// connected components: `next[c]` the components c links to, `incoming[c]`
// how many link to c, and `order` a topological order of them.
export function condense(ids, links) {
  const { groups, componentOf } = stronglyConnected(ids, links)
  const incoming = groups.map(() => 0), next = groups.map(() => new Set())
  for (const [from, targets] of links) {
    for (const to of targets) {
      const a = componentOf.get(from), b = componentOf.get(to)
      if (a !== b && !next[a].has(b)) { next[a].add(b); incoming[b]++ }
    }
  }
  const indegree = [...incoming], order = []
  indegree.forEach((n, i) => { if (!n) order.push(i) })
  for (const id of order) for (const to of next[id]) if (--indegree[to] === 0) order.push(to)
  return { groups, componentOf, next, incoming, order }
}
