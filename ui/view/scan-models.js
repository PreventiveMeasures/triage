// Presentation belongs to the client. The service supplies canonical ids and
// allowed effort values, using ai/src/models.js's `efforts` vocabulary.
const DEVELOPER_NAMES = new Map([
  ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['moonshotai', 'Moonshot AI'],
  ['google', 'Google'], ['nvidia', 'NVIDIA'], ['qwen', 'Qwen'], ['deepseek', 'DeepSeek'],
  ['x-ai', 'xAI'], ['z-ai', 'Z.ai'], ['mistralai', 'Mistral AI'], ['meta', 'Meta'], ['unbiased', 'Unbiased'],
])

// OpenRouter lists Meta's Muse models under `meta/` and Llama under
// `meta-llama/`, and a family's latest-model alias under a `~` prefix
// (`~unbiased/pareto-latest`). Each still names the one developer.
const DEVELOPER_ALIASES = new Map([['meta-llama', 'meta']])

// A model's name comes from its id, so a new model of a known family needs no
// entry: `qwen/qwen5-max` is Qwen5 Max and `z-ai/glm-6` GLM 6. Listed here are
// only the words not written as a capital and then lowercase letters.
const WORDS = new Map([
  ['gpt', 'GPT'], ['gptoss', 'GPT OSS'], ['oss', 'OSS'], ['chatgpt', 'ChatGPT'], ['api', 'API'],
  ['o', 'o'], ['4o', '4o'], ['glm', 'GLM'], ['flashx', 'FlashX'], ['deepseek', 'DeepSeek'],
  ['minimax', 'MiniMax'], ['mimo', 'MiMo'], ['qwq', 'QwQ'], ['lfm', 'LFM'], ['moe', 'MoE'],
])

function prettyWord(word) {
  const lower = word.toLowerCase()
  const known = WORDS.get(lower)
  if (known) return known
  // A family and its version (Qwen3.5, GLM5, o3), else a short code (K3, V4.1, M2.7).
  const versioned = /^([a-z]+)(\d+(?:\.\d+)*)$/u.exec(lower)
  if (versioned) {
    const [, family, version] = versioned
    return (WORDS.get(family) ?? (family.length > 2 ? capitalize(word.slice(0, family.length)) : family.toUpperCase())) + version
  }
  // Two letters or fewer are an abbreviation (VL, IT, R); a longer word is capitalized.
  if (/^[a-z]+$/u.test(lower)) return lower.length > 2 ? capitalize(word) : lower.toUpperCase()
  // Sizes and other codes: 35B, A3B, 2.4T, R1T2, 8x22B.
  if (/[a-z]/u.test(lower)) return lower.toUpperCase().replaceAll(/(?<=\d)X(?=\d)/gu, 'x')
  return word
}

function capitalize(word) {
  return word[0].toUpperCase() + word.slice(1)
}

function prettySlug(slug) {
  const words = slug.replace(/:free$/u, '').replaceAll('_', '-').split('-').filter(Boolean)
  const result = []
  for (let index = 0; index < words.length; index++) {
    const word = words[index]
    if (!/^\d+$/u.test(word) || !/^\d+$/u.test(words[index + 1] ?? '')) {
      result.push(prettyWord(word))
      continue
    }
    // Numbers in a row: a version split at its point (opus-4-5 is 4.5), else a
    // date kept whole (2024-11-20, 08-2024, 02-23).
    if (/^[1-9]\d?$/u.test(word) && /^\d{1,2}$/u.test(words[index + 1])) {
      result.push(`${word}.${words[++index]}`)
      continue
    }
    const date = [word]
    while (/^\d+$/u.test(words[index + 1] ?? '')) date.push(words[++index])
    result.push(date.join('-'))
  }
  return result.join(' ').replaceAll(/\bGPT (?=\d)/gu, 'GPT-')
}

export function modelName(id) {
  return prettySlug(id.includes('/') ? id.slice(id.indexOf('/') + 1) : id)
}

export function modelDeveloper(id) {
  const prefix = id.includes('/') ? id.split('/')[0].replace(/^~/u, '') : 'other'
  const key = DEVELOPER_ALIASES.get(prefix) ?? prefix
  return { key, name: DEVELOPER_NAMES.get(key) ?? (key === 'other' ? 'Other' : prettySlug(key)) }
}

export function effortName(effort) {
  return effort === 'xhigh' ? 'Extra high' : effort ? effort[0].toUpperCase() + effort.slice(1) : 'Unavailable'
}

export function defaultEffort(model) {
  return model.efforts.includes('max') ? 'max' : model.efforts.at(-1) ?? null
}

export async function fetchScanModels(signal, request = fetch) {
  const res = await request('/api/admin/scan/models', { credentials: 'same-origin', headers: { accept: 'application/json' }, signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json()
  return scanModelCatalogue(body)
}

export function scanModelCatalogue(body) {
  // An answer without one, not a TypeError, which scan/access.js takes for a
  // server it couldn't reach.
  // oxlint-disable-next-line unicorn/prefer-type-error
  if (!Array.isArray(body?.models)) throw new Error('No model catalogue returned')
  const models = body.models.filter((model) => typeof model?.id === 'string' && model.id.length > 0)
    .map((model) => ({
      id: model.id,
      efforts: Array.isArray(model.efforts) ? [...new Set(model.efforts.filter((effort) => typeof effort === 'string' && effort.length > 0))] : [],
    }))
  if (models.length === 0) throw new Error('No models available')
  return { models, defaultModel: models.find((model) => model.id === body.defaultModel)?.id ?? models[0].id }
}
