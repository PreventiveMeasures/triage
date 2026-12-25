// Keys joined into components, each a component of its own from when it is first found.
export function disjointSets<K>() {
  const parents = new Map<K, K>()
  const find = (key: K): K => {
    if (!parents.has(key)) parents.set(key, key)
    let root = key
    while (parents.get(root) !== root) {
      parents.set(root, parents.get(parents.get(root)!)!)
      root = parents.get(root)!
    }
    return root
  }
  // `b`'s component under `a`'s root.
  const join = (a: K, b: K) => { const root = find(a); parents.set(find(b), root) }
  return { find, join, keys: () => parents.keys() }
}
