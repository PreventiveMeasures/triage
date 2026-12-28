// The Activity views as their tests draw them: each asks for what it lacks as
// it renders, and shows what came as it renders next.
import { setImmediate } from 'node:timers/promises'
import { templateText } from './_lit.js'

// The clock stopped at `now` till `t` ends, going on only as it is moved.
export const stopClock = (t, now = Date.now()) => { t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now }) }

// `view` drawn, and what it asks for come, where answered.
export async function settled(view) {
  view.render()
  await setImmediate()
}

// What it shows then.
export async function drawn(view) {
  await settled(view)
  return templateText(view.render())
}

// The next page of a list or a history asked for, and come, where answered.
export async function readOn(reads) {
  reads.more()
  await setImmediate()
}

// `ms` on: what is due then runs, `view` where given is drawn, and what they ask for comes.
export async function elapse(t, ms, view = null) {
  t.mock.timers.tick(ms)
  view?.render()
  await setImmediate()
}

// `view` on the page till `t` ends, as one asking again is, drawn by its test
// alone, but where given what an update of it runs.
export function placed(t, view, performUpdate = () => {}) {
  Object.assign(view, { performUpdate }).connectedCallback()
  t.after(() => view.disconnectedCallback())
  return view
}
