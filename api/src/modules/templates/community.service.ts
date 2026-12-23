import { WorkspacesService } from '../workspaces/workspaces.service'
import type { Actor } from '../workspaces/workspace.types'
import { z } from 'zod'
import { Injectable } from '../../di'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { bool, json, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { randomId } from '../../common/ids'
import { DomainError, Forbidden, NotFound } from '../../common/errors'
import { ProjectsService } from '../projects/projects.service'
import { AppsService } from '../apps/apps.service'
import { ProjectDataService } from '../projectdb/project-data.service'
import { irToSqlite, metaStatements, type IrEntity, type Statement } from '../projectdb/ir-sqlite'
import { FILES_PREFIX } from '../storage/attachments.service'
import { StorageService } from '../storage/storage.service'
import { feedbackImage } from '../feedback/feedback.service'
import { templateCoverKey, templateCoverPrefix, thumbKey } from '../storage/keys'
import { readTemplateFiles, writeTemplateFiles } from './community-files'

export { readTemplateFiles, writeTemplateFiles }

export type TemplateStatus = 'pending' | 'approved' | 'rejected'

export type TemplateCategory = { id: string; nameZh: string; nameEn: string; sort: number }

/** A community template as lists show it: everything but the snapshot itself. */
export type CommunityTemplate = {
  id: string
  name: string
  description: string
  categoryId: string | null
  tags: string[]
  coverUrl: string | null
  status: TemplateStatus
  featured: boolean
  reviewNote: string | null
  uses: number
  author: string
  ownerId: string
  projectId: string | null
  appId: string
  tables: number
  createdAt: string
  updatedAt: string
}

export const publishTemplateInput = z.object({
  projectId: z.string().min(1).max(64),
  appId: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(280).default(''),
  categoryId: z.string().max(40).nullable().default(null),
  tags: z.array(z.string().trim().min(1).max(20)).max(5).default([]),
})
export type PublishTemplateInput = z.input<typeof publishTemplateInput>

export const categoryInput = z.object({
  id: z.string().trim().regex(/^[a-z0-9-]{2,40}$/, 'Lowercase letters, digits and hyphens'),
  nameZh: z.string().trim().min(1).max(30),
  nameEn: z.string().trim().min(1).max(40),
  sort: z.number().int().min(0).max(10_000).default(0),
})

const LIST = `SELECT t.id, t.name, t.description, t.category_id, t.tags, t.cover_url, t.status, t.featured,
    t.review_note, t.uses, t.owner_id, t.project_id, t.app_id, t.created_at, t.updated_at,
    coalesce(json_array_length(t.ir, '$.entities'), 0) AS tables,
    coalesce(nullif(u.name, ''), CASE WHEN instr(u.email, '@') > 0 THEN substr(u.email, 1, instr(u.email, '@') - 1) ELSE u.email END, '') AS author
  FROM lb_community_templates t LEFT JOIN "user" u ON u.id = t.owner_id`

const row = (r: Record<string, any>): CommunityTemplate => ({
  id: r.id, name: r.name, description: r.description, categoryId: r.category_id, tags: json<string[]>(r.tags, []),
  coverUrl: r.cover_url, status: r.status, featured: bool(r.featured), reviewNote: r.review_note,
  uses: Number(r.uses), author: r.author ?? '', ownerId: r.owner_id, projectId: r.project_id, appId: r.app_id,
  tables: Number(r.tables ?? 0), createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
})

/** What a review resets: an approval was for the snapshot a reviewer looked at. */
const BACK_TO_REVIEW = `status = 'pending', featured = 0, review_note = NULL, reviewed_by = NULL, reviewed_at = NULL`

/**
 * The snapshot's schema as statements for a new project's database. A snapshot made on SQLite
 * carries the DDL its project's database described itself with, plus labels and select options
 * from its entities; one published before the move has only its IR, which becomes tables the way
 * the migration made them for existing projects.
 */
export function snapshotSchema(ddl: string | null | undefined, ir: unknown): Statement[] {
  const entities = json<{ entities?: IrEntity[] } | null>(ir)?.entities ?? []
  if (!ddl?.trim()) return irToSqlite({ entities })
  // `describe` joins each object's own `CREATE …` text with a blank line; every one starts with CREATE.
  const statements: Statement[] = ddl.split(/;\s*\n\s*\n(?=\s*CREATE\s)/i)
    .map((sql) => sql.trim().replace(/;$/, '')).filter(Boolean).map((sql) => ({ sql }))
  return [...statements, ...entities.flatMap(metaStatements)]
}

/**
 * Templates people publish from their own apps, and the review that stands between publishing
 * and the gallery. Publishing takes a snapshot rather than pointing at the project, so the owner
 * can keep changing their app without changing what other people get, and a deleted project does
 * not take the template with it. The snapshot is the project's schema (SQLite DDL, never rows)
 * and its app's source, large files stored in parts (./community-files.ts).
 */
@Injectable()
export class CommunityTemplatesService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly projects: ProjectsService,
    private readonly apps: AppsService,
    private readonly data: ProjectDataService,
    private readonly storage: StorageService,
    private readonly workspaces: WorkspacesService,
  ) {}

  async categories(): Promise<TemplateCategory[]> {
    await this.schema.ready()
    const r = await this.pool.query('SELECT * FROM lb_template_categories ORDER BY sort, name_en')
    return r.rows.map((c) => ({ id: String(c.id), nameZh: String(c.name_zh), nameEn: String(c.name_en), sort: Number(c.sort) }))
  }

  /** The gallery: approved only, featured first, then what people actually use. */
  async gallery(): Promise<CommunityTemplate[]> {
    await this.schema.ready()
    const r = await this.pool.query(`${LIST} WHERE t.status = 'approved' ORDER BY t.featured DESC, t.uses DESC, t.created_at DESC LIMIT 200`)
    return r.rows.map(row)
  }

  async mine(userId: string): Promise<CommunityTemplate[]> {
    await this.schema.ready()
    const r = await this.pool.query(`${LIST} WHERE t.owner_id = $1 ORDER BY t.updated_at DESC`, [userId])
    return r.rows.map(row)
  }

  /** What the owner has already submitted for this app, so the publish form can show it. */
  async forApp(userId: string, appId: string): Promise<CommunityTemplate | null> {
    await this.schema.ready()
    const r = await this.pool.query(`${LIST} WHERE t.app_id = $1 AND t.owner_id = $2`, [appId, userId])
    return r.rows[0] ? row(r.rows[0]) : null
  }

  /** One template for its preview page. Unapproved ones are visible to their owner and admins only. */
  async get(id: string, viewer?: { id: string; isAdmin: boolean }) {
    await this.schema.ready()
    const r = await this.pool.query(`${LIST} WHERE t.id = $1`, [id])
    const t = r.rows[0] ? row(r.rows[0]) : null
    if (!t || (t.status !== 'approved' && t.ownerId !== viewer?.id && !viewer?.isAdmin)) throw new NotFound('Template not found')
    const app = t.projectId ? await this.pool.query('SELECT slug, published_at FROM lb_apps WHERE id = $1', [t.appId]) : null
    const live = app?.rows[0]?.published_at && app.rows[0].slug ? String(app.rows[0].slug) : null
    return { ...t, liveSlug: live }
  }

  /**
   * Publish an app as a template, or replace the snapshot of one already published. Either way it
   * goes (back) to review: an approval was for the snapshot a reviewer looked at, not for whatever
   * the app becomes later.
   */
  async publish(userId: string, raw: PublishTemplateInput) {
    const input = publishTemplateInput.parse(raw)
    await this.schema.ready()
    const project = await this.projects.find(input.projectId)
    if (!project || !await this.workspaces.forMember(userId, project.workspace_id)) throw new Forbidden('Not your project')
    const app = await this.apps.find(project.id, input.appId)
    if (!app) throw new NotFound('App not found')
    if (!app.published_at) throw new DomainError('Publish the app first: the template is made from the published version')
    const files = await this.apps.loadSnapshot(app.id)
    if (!files?.length) throw new DomainError('This app has no source to share yet')
    if (input.categoryId && !(await this.categories()).some((c) => c.id === input.categoryId)) throw new DomainError('Unknown category')
    const covered = await this.pool.query('SELECT cover_at FROM lb_apps WHERE id = $1', [app.id])
    const cover = covered.rows[0]?.cover_at ? FILES_PREFIX + thumbKey(project.id, app.id) : null
    const tags = [...new Set(input.tags.map((t) => t.toLowerCase()))]
    // Read from the database itself rather than the cached description: this is what remixes get.
    const { entities, ddl } = await this.data.describe(project.id, false)
    const ir = { version: 1, appName: input.name, entities }
    const kept = FILES_PREFIX + 'public/template/'
    const c = await this.pool.connect()
    let id: string
    try {
      await c.query('BEGIN')
      const r = await c.query(
        `INSERT INTO lb_community_templates(id, owner_id, project_id, app_id, name, description, category_id, tags, ir, ddl, files, cover_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'[]',$11)
         ON CONFLICT (app_id) DO UPDATE SET name = excluded.name, description = excluded.description,
           category_id = excluded.category_id, tags = excluded.tags, ir = excluded.ir, ddl = excluded.ddl,
           cover_url = CASE WHEN substr(lb_community_templates.cover_url, 1, length($12 || lb_community_templates.id || '/')) = $12 || lb_community_templates.id || '/'
             THEN lb_community_templates.cover_url ELSE excluded.cover_url END,
           ${BACK_TO_REVIEW}, updated_at = ${NOW}
         WHERE lb_community_templates.owner_id = excluded.owner_id
         RETURNING id`,
        ['t' + randomId(11), userId, project.id, app.id, input.name, input.description, input.categoryId,
          JSON.stringify(tags), JSON.stringify(ir), ddl, cover, kept])
      if (!r.rows[0]) throw new Forbidden('Not your template')
      id = String(r.rows[0].id)
      await writeTemplateFiles(c, id, files)
      await c.query('COMMIT')
    } catch (err) {
      await c.query('ROLLBACK')
      throw err
    } finally {
      c.release()
    }
    return { id }
  }

  async withdraw(userId: string, id: string) {
    await this.schema.ready()
    // The parts go with the row (lb_community_templates_parts_gc).
    const r = await this.pool.query('DELETE FROM lb_community_templates WHERE id = $1 AND owner_id = $2', [id, userId])
    if (!r.rowCount) throw new NotFound('Template not found')
    if (this.storage.enabled) await this.storage.deletePrefix(templateCoverPrefix(id)).catch(() => 0)
  }

  /**
   * A cover chosen by hand, for apps the automatic screenshot cannot photograph — a WebGL game in a
   * headless browser with no GPU comes out as its background colour. Resubmitting keeps it.
   *
   * A new key each time, because covers are served immutable and a replaced one needs a new URL.
   * The owner's change goes back to review, since the gallery shows the picture; an admin's does not.
   */
  async setCover(viewer: { id: string; isAdmin: boolean }, id: string, dataUrl: string) {
    if (!this.storage.enabled) throw new DomainError('Object storage is not configured, so covers cannot be uploaded')
    const { bytes, type } = feedbackImage(dataUrl)
    await this.schema.ready()
    const t = await this.pool.query('SELECT owner_id FROM lb_community_templates WHERE id = $1', [id])
    if (!t.rows[0]) throw new NotFound('Template not found')
    if (t.rows[0].owner_id !== viewer.id && !viewer.isAdmin) throw new Forbidden('Not your template')
    const key = templateCoverKey(id, randomId(12), type === 'image/png' ? '.png' : type === 'image/jpeg' ? '.jpg' : '.webp')
    await this.storage.put(key, bytes, type)
    const review = viewer.isAdmin ? '' : `, ${BACK_TO_REVIEW}`
    await this.pool.query(`UPDATE lb_community_templates SET cover_url = $2, updated_at = ${NOW}${review} WHERE id = $1`, [id, FILES_PREFIX + key])
    // The previous upload is unreachable once the row points here; sweep it rather than pay for it.
    for (const old of await this.storage.list(templateCoverPrefix(id)).catch(() => [] as string[]))
      if (old !== key) await this.storage.delete(old).catch(() => {})
    return { coverUrl: FILES_PREFIX + key, status: viewer.isAdmin ? null : ('pending' as const) }
  }

  /**
   * A new project from a template: its tables created in the project's own database from the
   * snapshot's DDL (or, for a template published before the move to SQLite, from its IR), then its
   * source. No rows — templates never carry any. Retrying with the same request id returns the
   * project the first attempt made; a failed attempt leaves no project behind.
   */
  async use({ userId, workspaceId }: Actor, id: string, name: string, requestId: string) {
    await this.schema.ready()
    const prior = await this.pool.query('SELECT project_id FROM lb_community_template_uses WHERE user_id = $1 AND request_id = $2', [userId, requestId])
    if (prior.rows[0]) return { projectId: String(prior.rows[0].project_id) }
    const t = await this.pool.query('SELECT ir, ddl, files, status FROM lb_community_templates WHERE id = $1', [id])
    if (!t.rows[0] || t.rows[0].status !== 'approved') throw new NotFound('Template not found')
    const files = await readTemplateFiles(this.pool, id, t.rows[0].files)
    const statements = snapshotSchema(t.rows[0].ddl as string | null, t.rows[0].ir)
    const project = await this.projects.create({ userId, workspaceId })
    try {
      // Named first: the description refreshed after the tables are made carries the name.
      await this.projects.setName(project.id, name)
      if (statements.length) await this.data.batch({ id: project.id, workspace_id: workspaceId, read_only: false }, statements, 'owner')
      else await this.data.refresh(project.id)
      if (files.length) await this.apps.saveSnapshot(project.id, files)
      const used = await this.pool.query(
        `INSERT INTO lb_community_template_uses(user_id, request_id, template_id, project_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT DO NOTHING RETURNING project_id`,
        [userId, requestId, id, project.id])
      if (!used.rows[0]) {
        // A concurrent retry of the same request finished first: theirs is the project.
        await this.projects.remove(project.id).catch(() => {})
        const won = await this.pool.query('SELECT project_id FROM lb_community_template_uses WHERE user_id = $1 AND request_id = $2', [userId, requestId])
        return { projectId: String(won.rows[0].project_id) }
      }
      await this.pool.query('UPDATE lb_community_templates SET uses = uses + 1 WHERE id = $1', [id])
    } catch (err) {
      await this.projects.remove(project.id).catch(() => {})
      throw err
    }
    return { projectId: project.id }
  }

  // ── Admin ──

  async review(status?: TemplateStatus): Promise<CommunityTemplate[]> {
    await this.schema.ready()
    const r = await this.pool.query(
      `${LIST} ${status ? 'WHERE t.status = $1' : ''} ORDER BY (t.status = 'pending') DESC, t.updated_at DESC LIMIT 300`,
      status ? [status] : [])
    return r.rows.map(row)
  }

  async decide(id: string, reviewer: string, patch: { status?: TemplateStatus; featured?: boolean; note?: string | null; categoryId?: string | null; tags?: string[] }) {
    await this.schema.ready()
    const sets: string[] = []
    const args: unknown[] = [id]
    const set = (sql: string, v: unknown) => { args.push(v); sets.push(`${sql} = $${args.length}`) }
    if (patch.status) {
      set('status', patch.status)
      set('reviewed_by', reviewer)
      sets.push(`reviewed_at = ${NOW}`)
      // Only an approved template can be featured; taking approval away takes that too.
      if (patch.status !== 'approved') sets.push('featured = 0')
    }
    if (patch.featured !== undefined) set('featured', patch.featured ? 1 : 0)
    if (patch.note !== undefined) set('review_note', patch.note || null)
    if (patch.categoryId !== undefined) set('category_id', patch.categoryId)
    if (patch.tags) set('tags', JSON.stringify([...new Set(patch.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 5)))
    if (!sets.length) return
    const r = await this.pool.query(`UPDATE lb_community_templates SET ${sets.join(', ')} WHERE id = $1
      ${patch.featured ? "AND status = 'approved'" : ''}`, args)
    if (!r.rowCount) throw new DomainError(patch.featured ? 'Approve the template before featuring it' : 'Template not found')
  }

  async saveCategory(raw: z.input<typeof categoryInput>) {
    const c = categoryInput.parse(raw)
    await this.schema.ready()
    await this.pool.query(
      `INSERT INTO lb_template_categories(id, name_zh, name_en, sort) VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO UPDATE SET name_zh = excluded.name_zh, name_en = excluded.name_en, sort = excluded.sort`,
      [c.id, c.nameZh, c.nameEn, c.sort])
  }

  async deleteCategory(id: string) {
    await this.schema.ready()
    await this.pool.query('DELETE FROM lb_template_categories WHERE id = $1', [id])
  }
}
