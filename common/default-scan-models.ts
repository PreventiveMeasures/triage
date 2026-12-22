// Shared starting catalogue for the UI and managed server until scan-service
// discovery supplies supported models and effort limits. Use undated aliases.
export function defaultScanModels(provider: string | null = null) {
  const ids = [
    'anthropic/claude-opus-5.6',
    'anthropic/claude-fable-5.2',
    'anthropic/claude-sonnet-5.6',
    'anthropic/claude-haiku-5.5',
    'openai/gpt-6.3-astra',
    'openai/gpt-6.2-astra',
    'openai/gpt-6.2-astra-pro',
    'openai/gpt-6.2-sol',
    'openai/gpt-6.2-sol-pro',
    'openai/gpt-6.1-terra',
    'openai/gpt-6.1-terra-pro',
    'openai/gpt-6-luna',
    'openai/gpt-6-luna-pro',
    'moonshotai/kimi-k3.1-pro',
    'moonshotai/kimi-k3',
    'google/gemini-4-carbon',
    'google/gemini-4-neon',
    'google/gemini-helium',
    'google/gemma-4-31b-it',
    'x-ai/grok-4.7',
    'z-ai/glm-5.4',
    'z-ai/glm-5.3',
    'qwen/qwen4-max',
    'qwen/qwen4-35b-a3b',
    'deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-v4-pro',
    'mistralai/mistral-5-flash',
    'mistralai/mistral-5-nano',
  ]
  // OpenRouter routes all listed providers. Direct-provider credentials only
  // expose that provider's models; no selection leaves the catalogue intact.
  const prefix = provider === 'moonshot' ? 'moonshotai' : provider
  const models = ids.filter(id => !['anthropic', 'openai', 'moonshot'].includes(provider ?? '') || id.startsWith(`${prefix}/`))
    .map(id => ({ id, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }))
  return { models, defaultModel: models[0]!.id }
}
