export type SemanticCheck = {
  ok: boolean
  reason: string
}

export function validateCompletion(output: unknown, checks: Array<(output: unknown) => SemanticCheck>): SemanticCheck {
  for (const check of checks) {
    const r = check(output)
    if (!r.ok) return r
  }
  return { ok: true, reason: 'ok' }
}

export function hasKeys(keys: string[]): (output: unknown) => SemanticCheck {
  return (output: unknown) => {
    if (!output || typeof output !== 'object') return { ok: false, reason: 'output not object' }
    for (const k of keys) {
      if (!(k in (output as Record<string, unknown>))) return { ok: false, reason: 'missing key: ' + k }
    }
    return { ok: true, reason: 'ok' }
  }
}
