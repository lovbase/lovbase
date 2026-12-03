// Over HTTP, BLOB values travel as `{ "$base64": "…" }` (the sandbox Worker does the same).
// A Buffer has already been through its own toJSON by the time a replacer sees it.
export function toBase64(_key: string, value: unknown) {
  if (value instanceof Uint8Array) return { $base64: Buffer.from(value).toString('base64') }
  const v = value as { type?: unknown; data?: unknown }
  if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { $base64: Buffer.from(v.data as number[]).toString('base64') }
  return value
}
export function fromBase64(_key: string, value: unknown) {
  const v = value as { $base64?: unknown }
  return v && typeof v === 'object' && typeof v.$base64 === 'string' && Object.keys(v).length === 1
    ? new Uint8Array(Buffer.from(v.$base64, 'base64')) : value
}
