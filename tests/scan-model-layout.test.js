import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { defaultScanModels } from '../common/default-scan-models.ts'
import { modelColumns, modelRows, modelSections } from '../ui/view/scan-model-layout.js'
import { modelDeveloper, modelName } from '../ui/view/scan-models.js'

test('GPT pairs use one row in either catalogue order, retaining each variant’s effort limits', () => {
  const base = { id: 'openai/gpt-6-astra', efforts: ['low', 'high'] }
  const pro = { id: 'openai/gpt-6-astra-pro', efforts: ['high', 'max'] }
  const other = { id: 'anthropic/claude-opus-5', efforts: ['max'] }
  for (const models of [[base, other, pro], [pro, other, base]]) {
    assert.deepEqual(modelRows(models), [{ ...base, pro }, other])
  }
  assert.deepEqual(base, { id: 'openai/gpt-6-astra', efforts: ['low', 'high'] })
  assert.deepEqual(pro, { id: 'openai/gpt-6-astra-pro', efforts: ['high', 'max'] })
})

test('unpaired models and non-GPT Pro names remain independently selectable', () => {
  const models = [
    'openai/gpt-6-astra', 'another/gpt-6-astra-pro',
    'gpt-6-other-pro', 'gpt-6-other-mini',
    'anthropic/claude-opus-5', 'anthropic/claude-opus-5-pro',
    'provider/notgpt-test', 'provider/notgpt-test-pro',
  ].map(id => ({ id, efforts: [] }))
  assert.deepEqual(modelRows(models), models)
})

test('unqualified GPT pairs and pairs in separate namespaces keep their own variants', () => {
  const models = ['gpt-test', 'gpt-test-pro', 'openai/gpt-test', 'openai/gpt-test-pro', 'other/gpt-test-pro', 'other/gpt-test'].map(id => ({ id, efforts: [] }))
  assert.deepEqual(modelRows(models), [
    { ...models[0], pro: models[1] },
    { ...models[2], pro: models[3] },
    { ...models[5], pro: models[4] },
  ])
})

test('long providers remain a single section while GPT families retain every canonical model', () => {
  const models = Array.from({ length: 17 }, (_, index) => [
    { id: `openai/gpt-test-${index}-pro`, efforts: ['max'] },
    { id: `openai/gpt-test-${index}`, efforts: ['high'] },
  ]).flat()
  const sections = modelSections(models)
  assert.deepEqual(sections.map(section => section.models.length), [17])
  const columns = modelColumns(sections, 3)
  assert.equal(columns.length, 1)
  const rows = columns.flat().flatMap(section => section.models)
  assert.equal(rows.length, 17)
  assert.deepEqual(rows.flatMap(row => [row.pro.id, row.id]), models.map(model => model.id))
})

test('Meta and Unbiased models are each one section under their own developer', () => {
  const ids = ['meta/muse-wonder', 'meta-llama/llama-4-maverick', 'unbiased/pareto-26.9', '~unbiased/pareto-latest']
  const sections = modelSections(ids.map(id => ({ id, efforts: [] })))
  assert.deepEqual(sections.map(section => [section.key, section.models.map(model => model.id)]), [
    ['meta', ['meta/muse-wonder', 'meta-llama/llama-4-maverick']],
    ['unbiased', ['unbiased/pareto-26.9', '~unbiased/pareto-latest']],
  ])
  assert.deepEqual(ids.map(id => [modelDeveloper(id).name, modelName(id)]), [
    ['Meta', 'Muse Wonder'], ['Meta', 'Llama 4 Maverick'], ['Unbiased', 'Pareto 26.9'], ['Unbiased', 'Pareto Latest'],
  ])
})

test('a model is named from its id alone, a new one of a known family included', () => {
  const names = {
    'z-ai/glm-5.4': 'GLM 5.4',
    'z-ai/glm-6': 'GLM 6',
    'z-ai/glm-5.3-flashx': 'GLM 5.3 FlashX',
    'z-ai/glm-4.6v': 'GLM 4.6V',
    'qwen/qwen4-max': 'Qwen4 Max',
    'qwen/qwen5-max': 'Qwen5 Max',
    'qwen/qwen4-35b-a3b': 'Qwen4 35B A3B',
    'qwen/qwen3.8-2.4t-a95b': 'Qwen3.8 2.4T A95B',
    'qwen/qwen3-vl-235b-a22b-instruct': 'Qwen3 VL 235B A22B Instruct',
    'qwen/qwq-32b': 'QwQ 32B',
    'openai/gpt-6.3-astra-pro': 'GPT-6.3 Astra Pro',
    'openai/gpt-oss-120b': 'GPT OSS 120B',
    'openai/gpt-4o-2024-11-20': 'GPT-4o 2024-11-20',
    'openai/o3-pro': 'o3 Pro',
    'anthropic/claude-opus-5-5': 'Claude Opus 5.5',
    'anthropic/claude-sonnet-6': 'Claude Sonnet 6',
    'moonshotai/kimi-k4': 'Kimi K4',
    'moonshotai/kimi-k3.1-pro': 'Kimi K3.1 Pro',
    'deepseek/deepseek-v5-flash': 'DeepSeek V5 Flash',
    'deepseek/deepseek-r1-0528': 'DeepSeek R1 0528',
    'google/gemma-4-31b-it': 'Gemma 4 31B IT',
    'minimax/minimax-m4': 'MiniMax M4',
    'mistralai/mixtral-8x22b-instruct': 'Mixtral 8x22B Instruct',
    'mistralai/mistral-large-4-0': 'Mistral Large 4.0',
    'cohere/command-r-plus-08-2024': 'Command R Plus 08-2024',
    'nvidia/nemotron-3.5-super-vl': 'Nemotron 3.5 Super VL',
  }
  assert.deepEqual(Object.fromEntries(Object.keys(names).map(id => [id, modelName(id)])), names)
  assert.equal(modelDeveloper('minimax/minimax-m4').name, 'MiniMax')
})

function catalogue(lengths) {
  return lengths.flatMap((length, provider) => Array.from({ length }, (_, model) => ({ id: `provider-${provider}/model-${model}` })))
}

test('an eight-model provider and two three-model providers fill all three columns', () => {
  const sections = modelSections(catalogue([8, 3, 3]))
  const columns = modelColumns(sections, 3)
  assert.deepEqual(columns.map(column => column.map(section => section.models.length)), [[8], [3], [3]])
})

test('sparse and long catalogues retain every model and never allocate empty columns', () => {
  for (const lengths of [[], [1], [8, 3, 3], [3, 8, 3], [3, 3, 8], [25, 1, 1], [1, 25, 1], [1, 1, 25], [80, 65, 1, 2], Array.from({ length: 15 }, () => 1)]) {
    const models = catalogue(lengths)
    const sections = modelSections(models)
    for (const count of [1, 2, 3]) {
      const columns = modelColumns(sections, count)
      assert.equal(columns.length, Math.min(count, sections.length))
      assert.ok(columns.every(column => column.length > 0))
      assert.deepEqual(columns.flat(), sections)
      assert.deepEqual(columns.flat().flatMap(section => section.models), models)
    }
  }
})

function cost(list) { return list.reduce((sum, section) => sum + section.models.length * 2 + 3, 0) }

function bestThreeColumnHeight(sections) {
  // Exhaustively try every cut as an independent oracle for the packer.
  let best = Infinity
  for (let first = 1; first < sections.length - 1; first++) {
    for (let second = first + 1; second < sections.length; second++) {
      best = Math.min(best, Math.max(cost(sections.slice(0, first)), cost(sections.slice(first, second)), cost(sections.slice(second))))
    }
  }
  return best
}

test('column height matches the best ordered partition for varied group lengths', () => {
  for (let long = 1; long <= 32; long++) {
    for (let short = 1; short <= 8; short++) {
      for (const lengths of [[long, short, 1], [short, long, 1], [short, 1, long]]) {
        const sections = modelSections(catalogue(lengths))
        const columns = modelColumns(sections, 3)
        assert.equal(columns.length, 3)
        assert.equal(Math.max(...columns.map(cost)), bestThreeColumnHeight(sections), lengths.join(', '))
        assert.deepEqual(columns.flat(), sections)
      }
    }
  }
})

describe('default scan models', () => {
  test('unselected and OpenRouter providers expose every default model with Opus 5.6 as the default', () => {
    const defaults = defaultScanModels()
    assert.equal(defaults.defaultModel, 'anthropic/claude-opus-5.6')
    assert.deepEqual(defaultScanModels('anthropic').models.map(model => modelName(model.id)), ['Claude Opus 5.6', 'Claude Fable 5.2', 'Claude Sonnet 5.6', 'Claude Haiku 5.5'])
    assert.deepEqual(defaultScanModels(null), defaults)
    assert.deepEqual(defaultScanModels('openrouter'), defaults)
    assert.ok(defaults.models.some(model => model.id === 'qwen/qwen4-max'))
    assert.equal(modelName('qwen/qwen4-max'), 'Qwen4 Max')
    const ids = defaults.models.map(model => model.id)
    assert.equal(ids.indexOf('qwen/qwen4-35b-a3b'), ids.indexOf('qwen/qwen4-max') + 1)
    assert.ok(!ids.includes('google/gemini-4-argon'))
    assert.ok(defaults.models.some(model => model.id === 'z-ai/glm-5.4'))
    assert.ok(defaults.models.some(model => model.id === 'deepseek/deepseek-v4-pro'))
    assert.deepEqual(ids.filter(id => id.startsWith('mistralai/')), ['mistralai/mistral-5-flash', 'mistralai/mistral-5-nano'])
    assert.equal(modelName('mistralai/mistral-5-flash'), 'Mistral 5 Flash')
    assert.equal(modelName('mistralai/mistral-5-nano'), 'Mistral 5 Nano')
    assert.ok(defaults.models.some(model => model.id === 'google/gemini-4-carbon'))
    assert.equal(ids.indexOf('google/gemini-4-neon'), ids.indexOf('google/gemini-4-carbon') + 1)
    assert.equal(ids.indexOf('google/gemini-helium'), ids.indexOf('google/gemini-4-neon') + 1)
    assert.equal(modelName('google/gemini-4-neon'), 'Gemini 4 Neon')
    assert.ok(!ids.includes('google/gemini-4-hydrogen'))
    assert.equal(modelName('google/gemini-helium'), 'Gemini Helium')
  })

  test('direct-provider defaults contain only their own models and keep GPT Pro pairs', () => {
    const full = defaultScanModels()
    for (const provider of ['anthropic', 'openai', 'moonshot']) {
      const filtered = defaultScanModels(provider)
      const expected = full.models.filter(model => model.id.startsWith(`${provider === 'moonshot' ? 'moonshotai' : provider}/`))
      assert.deepEqual(filtered.models, expected)
      assert.equal(filtered.defaultModel, expected[0].id)
    }
    assert.equal(defaultScanModels('openai').defaultModel, 'openai/gpt-6.3-astra')
    assert.equal(defaultScanModels('moonshot').defaultModel, 'moonshotai/kimi-k3.1-pro')
    assert.deepEqual(defaultScanModels('moonshot').models.map(model => model.id), ['moonshotai/kimi-k3.1-pro', 'moonshotai/kimi-k3'])
    assert.deepEqual(modelRows(defaultScanModels('openai').models).map(model => [model.id, model.pro?.id]), [
      ['openai/gpt-6.3-astra', undefined],
      ['openai/gpt-6.2-astra', 'openai/gpt-6.2-astra-pro'],
      ['openai/gpt-6.2-sol', 'openai/gpt-6.2-sol-pro'],
      ['openai/gpt-6.1-terra', 'openai/gpt-6.1-terra-pro'],
      ['openai/gpt-6-luna', 'openai/gpt-6-luna-pro'],
    ])
  })
})
