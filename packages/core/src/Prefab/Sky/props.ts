import type { PropertyField } from '../../Editor/EditorHelper'

/**
 * `defaults` with the values of `props` that have the same type: what a scene file says, where it says something sensible.
 * Arrays and objects are copied, so the defaults are never changed through the result
 */
export function readProps<T extends object>(defaults: T, props?: Record<string, unknown>): T {
  const out = structuredClone(defaults) as Record<string, unknown>
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = props?.[key]
    if (value === undefined)
      continue
    if (typeof fallback === 'number' && typeof value === 'number' && Number.isFinite(value))
      out[key] = value
    else if (typeof fallback === typeof value && typeof value !== 'number' && !Array.isArray(fallback))
      out[key] = value
    else if (Array.isArray(fallback) && Array.isArray(value) && value.length === fallback.length && value.every(v => typeof v === typeof fallback[0]))
      out[key] = [...value as unknown[]]
  }
  return out as T
}

export function slider(label: string, min: number, max: number, step: number, getValue: () => number, setValue: (v: number) => void): PropertyField {
  return {
    type: 'slider',
    label,
    min,
    max,
    step,
    getValue,
    setValue,
  }
}
