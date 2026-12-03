import type { Queryable } from '../../database/pool.provider'
import { json, NOW } from '../../database/sql'
import type { AppFile } from './apps.service'

// ── Where an app's source tree is stored ──
// `lb_app_files.files` holds the tree as one JSON array. A database value has a size ceiling
// (Durable Object SQLite refuses values of roughly 10 MB), and one 3D model or bundled archive is
// enough to reach it. So a file whose content is large is kept out of the array: its entry stays,
// with empty content, its part count and its decoded size, and the content is split across rows
// of `lb_app_file_parts`. Readers go through `readSource` and never see the difference.

/** Content longer than this many characters is stored in parts of this size. */
export const PART_CHARS = 512 * 1024

/** An element of `lb_app_files.files`. `parts`/`bytes` are set when the content lives in parts. */
export type StoredFile = AppFile & { parts?: number; bytes?: number }
type Part = { path: string; seq: number; data: string }

const decodedBytes = (f: AppFile) => Buffer.byteLength(f.content ?? '', f.encoding === 'base64' ? 'base64' : 'utf8')

/** Splits a string into parts without separating the two halves of a surrogate pair. */
function slices(text: string): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length;) {
    let end = Math.min(text.length, i + PART_CHARS)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
    out.push(text.slice(i, end))
    i = end
  }
  return out
}

export function splitSource(files: AppFile[]): { manifest: StoredFile[]; parts: Part[] } {
  const parts: Part[] = []
  const manifest = files.map((f): StoredFile => {
    if ((f.content ?? '').length <= PART_CHARS) return f
    const pieces = slices(f.content)
    pieces.forEach((data, seq) => parts.push({ path: f.path, seq, data }))
    return { ...f, content: '', parts: pieces.length, bytes: decodedBytes(f) }
  })
  return { manifest, parts }
}

/**
 * Where a tree's large contents go: a parts table keyed by its owner (`key`), then path and seq.
 * App sources use `lb_app_file_parts`; community template snapshots have their own table.
 */
export type PartTable = { table: 'lb_app_file_parts' | 'lb_community_template_parts'; key: 'app_id' | 'template_id' }
export const APP_PARTS: PartTable = { table: 'lb_app_file_parts', key: 'app_id' }

/**
 * Replaces an owner's parts with this tree's and returns the manifest to store in its place (the
 * tree with large contents taken out). Run it inside the caller's transaction.
 */
export async function writeParts(db: Queryable, store: PartTable, owner: string, files: AppFile[]): Promise<StoredFile[]> {
  const { manifest, parts } = splitSource(files)
  await db.query(`DELETE FROM ${store.table} WHERE ${store.key}=$1`, [owner])
  for (const p of parts)
    await db.query(`INSERT INTO ${store.table}(${store.key},path,seq,data) VALUES($1,$2,$3,$4)`, [owner, p.path, p.seq, p.data])
  return manifest
}

/** Puts the parted content back into a stored manifest (a JSON array, as read from its column). */
export async function readParts(db: Queryable, store: PartTable, owner: string, files: unknown): Promise<AppFile[] | null> {
  const stored = json<StoredFile[] | null>(files)
  if (!stored) return null
  if (!stored.some((f) => f.parts)) return stored
  const rows = (await db.query(`SELECT path, data FROM ${store.table} WHERE ${store.key}=$1 ORDER BY path, seq`, [owner])).rows
  const content = new Map<string, string[]>()
  for (const r of rows) {
    const list = content.get(String(r.path)) ?? []
    list.push(String(r.data))
    content.set(String(r.path), list)
  }
  return stored.map(({ parts, bytes: _bytes, ...f }) => parts ? { ...f, content: (content.get(f.path) ?? []).join('') } : f)
}

/** Replaces an app's stored tree. Run it inside the caller's transaction. */
export async function writeSource(db: Queryable, appId: string, files: AppFile[]) {
  const manifest = await writeParts(db, APP_PARTS, appId, files)
  await db.query(
    `INSERT INTO lb_app_files (app_id, files, updated_at) VALUES ($1, $2, ${NOW})
     ON CONFLICT (app_id) DO UPDATE SET files = EXCLUDED.files, updated_at = ${NOW}`,
    [appId, JSON.stringify(manifest)])
}

/** Puts the parted content back into a stored tree (`files` as read from `lb_app_files`). */
export function readSource(db: Queryable, appId: string, files: unknown): Promise<AppFile[] | null> {
  return readParts(db, APP_PARTS, appId, files)
}

/** One parted file's content. */
export async function readPartedFile(db: Queryable, appId: string, path: string): Promise<string> {
  const rows = (await db.query('SELECT data FROM lb_app_file_parts WHERE app_id=$1 AND path=$2 ORDER BY seq', [appId, path])).rows
  return rows.map((r) => String(r.data)).join('')
}
