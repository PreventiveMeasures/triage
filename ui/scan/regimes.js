import { defaultEffort } from '../view/scan-models.js'
import { SCAN_REGIME_MODES } from '../../common/managed/scan-schedule.ts'

// Shared with the server's schedule validation.
export const REGIME_MODES = SCAN_REGIME_MODES
const regimeKey = regime => JSON.stringify([regime.mode, regime.model, regime.effort, regime.isolate])

export function sharedRegimeModel(regimes) {
  const first = regimes[0]
  return first?.model && regimes.every(row => row.model === first.model && row.effort === first.effort)
    ? { model: first.model, effort: first.effort } : null
}

// `selection`'s model and effort where `catalogue` has them, else its defaults; null where it has no model.
export function normalizeModel(selection, catalogue) {
  const model = catalogue.models.find(candidate => candidate.id === selection?.model)
    ?? catalogue.models.find(candidate => candidate.id === catalogue.defaultModel) ?? catalogue.models[0]
  if (!model) return null
  return { model: model.id, effort: model.efforts.includes(selection?.effort) ? selection.effort : defaultEffort(model) }
}

export function normalizeRegimes(regimes, catalogue) {
  if (catalogue.models.length === 0) return []
  return (regimes.length > 0 ? regimes : [{ mode: 'generic', isolate: false }]).map(regime => ({ ...regime,
    mode: REGIME_MODES.includes(regime.mode) ? regime.mode : 'generic', ...normalizeModel(regime, catalogue), isolate: !!regime.isolate }))
}

export function duplicateRegimes(regimes) {
  const seen = new Set()
  return regimes.map(regime => {
    const key = regimeKey(regime)
    const duplicate = seen.has(key)
    seen.add(key)
    return duplicate
  })
}
