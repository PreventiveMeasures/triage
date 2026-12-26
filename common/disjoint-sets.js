// Keys joined into components, each a component of its own from when it is first found.
export function disjointSets() {
  const parents = new Map()
  const find = key => {
    if (!parents.has(key)) parents.set(key, key)
    let root = key
    while (parents.get(root) !== root) {
      parents.set(root, parents.get(parents.get(root)))
      root = parents.get(root)
    }
    return root
  }
  // `b`'s component under `a`'s root.
  const join = (a, b) => { const root = find(a); parents.set(find(b), root) }
  return { find, join, keys: () => parents.keys() }
}
