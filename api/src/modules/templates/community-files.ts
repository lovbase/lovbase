import type { Queryable } from '../../database/pool.provider'
import type { AppFile } from '../apps/apps.service'
import { readParts, writeParts, type PartTable } from '../apps/source-store'

// ── A community template's source snapshot ──
// Stored like an app's source (api/src/modules/apps/source-store.ts): `lb_community_templates.files`
// holds the tree with large contents taken out, and those contents sit in pieces in
// `lb_community_template_parts`. A trigger drops the pieces with the template.

const TEMPLATE_PARTS: PartTable = { table: 'lb_community_template_parts', key: 'template_id' }

/**
 * Replaces a template's stored files. The row must already exist. Run it inside the caller's
 * transaction; the one-off migration calls it for each copied row (with the parsed files array).
 */
export async function writeTemplateFiles(db: Queryable, templateId: string, files: AppFile[]) {
  const manifest = await writeParts(db, TEMPLATE_PARTS, templateId, files)
  await db.query('UPDATE lb_community_templates SET files = $2 WHERE id = $1', [templateId, JSON.stringify(manifest)])
}

/** A template's files whole again (`files` as read from its row). */
export async function readTemplateFiles(db: Queryable, templateId: string, files: unknown): Promise<AppFile[]> {
  return (await readParts(db, TEMPLATE_PARTS, templateId, files)) ?? []
}
