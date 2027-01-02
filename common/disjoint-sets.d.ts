export function disjointSets<K>(): { find(key: K): K; join(a: K, b: K): void; keys(): MapIterator<K> }
