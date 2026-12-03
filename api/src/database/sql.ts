// ── Small helpers for the platform database's SQLite dialect ──
// Timestamps are ISO-8601 UTC text in one fixed shape (what `Date#toISOString` produces), so they
// sort and compare as text; booleans are 0/1; JSON is text. These turn values back into what the
// code around them expects. See docs/platform-sqlite.md for the full porting guide.

/** SQL for "now", in the same shape as `new Date().toISOString()`. */
export const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`

/** SQL for now plus a modifier, e.g. `nowPlus('+1 hour')`, `nowPlus('-30 days')`. */
export const nowPlus = (modifier: string) => {
  if (!/^[+-]\d+(\.\d+)? (seconds?|minutes?|hours?|days?|months?|years?)$/.test(modifier)) throw new Error(`bad time modifier: ${modifier}`)
  return `strftime('%Y-%m-%dT%H:%M:%fZ','now','${modifier}')`
}

/** A timestamp parameter: what to bind for "now + ms". */
export const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString()
export const iso = (d: Date | number | string = new Date()) => new Date(d).toISOString()

/** A stored timestamp (or null) as a Date. */
export function date(v: unknown): Date | null {
  if (v === null || v === undefined || v === '') return null
  if (v instanceof Date) return v
  const d = new Date(typeof v === 'number' ? v : String(v))
  return Number.isNaN(d.getTime()) ? null : d
}

/** A stored 0/1 (or anything truthy) as a boolean. */
export const bool = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true'

/** A stored JSON text column as a value; already-parsed values pass through. */
export function json<T = unknown>(v: unknown, fallback: T | null = null): T {
  if (v === null || v === undefined) return fallback as T
  if (typeof v !== 'string') return v as T
  try { return JSON.parse(v) as T } catch { return fallback as T }
}

/** A row with the named columns decoded: `decode(row, { json: ['ir'], bool: ['read_only'], date: ['created_at'] })`. */
export function decode<R extends Record<string, unknown>>(
  row: R,
  cols: { json?: string[]; bool?: string[]; date?: string[] },
): R {
  if (!row) return row
  const out: Record<string, unknown> = { ...row }
  for (const c of cols.json ?? []) if (c in out) out[c] = json(out[c])
  for (const c of cols.bool ?? []) if (c in out) out[c] = bool(out[c])
  for (const c of cols.date ?? []) if (c in out) out[c] = date(out[c])
  return out as R
}

/** `IN (…)` for an array parameter: `WHERE id IN ${inJson(1)}` with the array bound as $1. */
export const inJson = (n: number) => `(SELECT value FROM json_each($${n}))`
