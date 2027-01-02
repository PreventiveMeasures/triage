import { LitElement } from 'lit'

// A reactive state starting as `initial`, or as what it returns.
export const initially = initial => ({ state: true, initial })

// `Base`, each property of it and of its subclasses starting as the `initial` its options name, if any.
export const Seeded = Base => class extends Base {
  constructor() {
    super()
    for (const [name, { initial }] of this.constructor.elementProperties) {
      if (initial !== undefined) this[name] = typeof initial === 'function' ? initial() : initial
    }
  }
}

export const SeededElement = Seeded(LitElement)
