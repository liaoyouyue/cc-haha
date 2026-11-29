import { getProviderRuntimeEnvironment } from './providerRuntimeContext.js'

export const OUTPUT_BUDGET_SOURCE_HEADER = 'x-cc-haha-output-budget-source'
export type OutputBudgetSource = 'default' | 'explicit'

// Request-local metadata must never leak into the provider's JSON body or
// persisted conversation. Weak keys also release logging/retry probe requests.
const sources = new WeakMap<object, OutputBudgetSource>()
const outputLimitRetryBudgets = new WeakMap<object, number>()

export function markOutputBudgetSource<T extends object>(params: T, source: OutputBudgetSource): T {
  sources.set(params, source)
  return params
}

export function getOutputBudgetSource(params: object): OutputBudgetSource | undefined {
  return sources.get(params)
}

// Recovery evidence belongs to this exact request/response, not the settings
// observed after streaming. Keep it out of transcripts and resumed sessions.
export function markOutputLimitRetryBudget<T extends object>(message: T, budget: number): T {
  outputLimitRetryBudgets.set(message, budget)
  return message
}

export function getOutputLimitRetryBudget(message: object): number | undefined {
  return outputLimitRetryBudgets.get(message)
}

export function isLocalProtocolProxy(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false
  try {
    const url = new URL(baseUrl)
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && /^\/proxy(?:\/|$)/.test(url.pathname)
  } catch {
    return false
  }
}

export function getOutputBudgetHeaders(
  params: object,
  baseUrl = getProviderRuntimeEnvironment().ANTHROPIC_BASE_URL,
): Record<string, string> {
  return isLocalProtocolProxy(baseUrl)
    ? { [OUTPUT_BUDGET_SOURCE_HEADER]: sources.get(params) ?? 'explicit' }
    : {}
}

export function getConfiguredProviderOutputBudget(env: Readonly<NodeJS.ProcessEnv> = getProviderRuntimeEnvironment()): number | undefined {
  const raw = env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS
  if (!raw || !/^\d+$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}
