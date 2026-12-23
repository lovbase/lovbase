import { effectivePlan } from '@lovbase/core/billing'
import { LimitsService } from '../limits/limits.service'
import { Injectable } from '../../di'
import { z } from 'zod'
import { emptyIR } from '@lovbase/core/ir'
import { planOf } from '@lovbase/core/plans'
import { templates, type TemplateId } from '@lovbase/core/templates'
import type { Cell, TemplateRows } from '@lovbase/core/template-data'
import { InjectPool, type Pool, type Queryable } from '../../database/pool.provider'
import { bool } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { randomId } from '../../common/ids'
import { DomainError, NotFound, PlanLimit } from '../../common/errors'
import { ProjectDataService } from '../projectdb/project-data.service'
import { ProjectDbService } from '../projectdb/project-db.service'
import type { AppFile } from '../apps/apps.service'
import { writeSource } from '../apps/source-store'
import { templateDefinition } from './registry'

export const remixInput = z.object({
  templateId: z.enum(templates.map((t) => t.id) as [TemplateId, ...TemplateId[]]),
  version: z.literal(1),
  name: z.string().trim().min(1).max(80),
  locale: z.enum(['zh', 'en']),
  requestId: z.string().uuid(),
})
export type RemixInput = z.infer<typeof remixInput>
export const DEMO_PROJECT = 'templateinventoryv1'

type Template = ReturnType<typeof templateDefinition>
const DEMO_OWNER = '__templates__'

/**
 * Projects made from a template. The platform's rows (project, app, source files) are written to
 * the platform database first; then the template installs its tables and sample data into the project's own
 * database. A failed install takes the rows back out, so nothing half-made is left behind.
 */
@Injectable()
export class TemplatesService {
  /** Demo builds in flight, by demo id. */
  private readonly demos = new Map<string, Promise<string>>()

  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly limits: LimitsService,
    private readonly data: ProjectDataService,
    private readonly db: ProjectDbService,
  ) {}

  async create(userId: string, raw: RemixInput) {
    const input = remixInput.parse(raw)
    const template = templateDefinition(input.templateId, input.version)
    // Loaded before the transaction (later calls hit the cache): no file I/O while it holds the database.
    await template.files()
    await this.schema.ready()
    const id = 'a' + randomId(11)
    const c = await this.pool.connect()
    try {
      // Transactions on the platform database run one at a time, so this quota check cannot race
      // an ordinary blank-project creation by the same account.
      await c.query('BEGIN')
      const prior = await c.query(
        'SELECT * FROM lb_template_instances WHERE user_id=$1 AND request_id=$2',
        [userId, input.requestId],
      )
      if (prior.rows[0]) {
        if (prior.rows[0].template_id !== input.templateId || prior.rows[0].version !== input.version)
          throw new DomainError('request_conflict')
        await c.query('COMMIT')
        return { projectId: prior.rows[0].project_id as string, appId: prior.rows[0].project_id as string }
      }
      const account = await c.query('SELECT * FROM "user" WHERE id=$1', [userId])
      if (!account.rows[0]) throw new NotFound('Account not found')
      const count = await c.query('SELECT count(*) AS n FROM lb_projects WHERE owner_id=$1', [userId])
      const cap = planOf(effectivePlan(account.rows[0])).projects
      if (cap !== null && count.rows[0].n >= cap)
        throw new PlanLimit('Project limit reached')
      await this.limits.lock(c, userId)
      await this.limits.assertAccount(userId, c)
      await this.insertProject(c, id, userId, input.name, false)
      await this.insertInstance(c, id, userId, input.locale, false, input.requestId, template)
      await this.insertApp(c, id, userId, input.name, input.locale, template)
      await this.limits.assertAccount(userId, c)
      await c.query('COMMIT')
    } catch (err) {
      await c.query('ROLLBACK')
      throw err
    } finally {
      c.release()
    }
    try {
      await this.data.template({ id, owner_id: userId, read_only: false }, template.id, 'install', input.locale)
      // The sample data counts too: a project that lands over the quota is not made.
      await this.limits.assertAccount(userId)
    } catch (err) {
      await this.discard(id).catch(() => {})
      throw err
    }
    return { projectId: id, appId: id }
  }

  /**
   * The read-only demo behind each template's preview. Built once: a second caller in this process
   * waits for the build in flight rather than seeing the database empty. No transaction is held
   * across the install — it talks to the project's database, which may be across the network.
   */
  async ensureDemo(templateId: TemplateId = 'inventory', version = 1): Promise<string> {
    const template = templateDefinition(templateId, version)
    let pending = this.demos.get(template.demoId)
    if (!pending) {
      pending = this.buildDemo(template).finally(() => this.demos.delete(template.demoId))
      this.demos.set(template.demoId, pending)
    }
    return pending
  }

  private async buildDemo(template: Template): Promise<string> {
    const demoId = template.demoId
    await this.schema.ready()
    const prior = await this.pool.query(
      'SELECT seed_revision FROM lb_template_instances WHERE project_id=$1 AND demo=1',
      [demoId],
    )
    // A demo seeded by an older revision of the sample data is rebuilt under the same id, so links
    // to it keep working. Copies users made from the old data are theirs and stay as they are.
    if (prior.rowCount && Number(prior.rows[0].seed_revision) === template.seedRevision) return demoId
    // Leftovers of an attempt that failed part-way, or the stale demo.
    await this.discard(demoId)
    await this.insertProject(this.pool, demoId, DEMO_OWNER, template.name.en, true)
    // Straight to the database: the demo belongs to no account, so it has no storage to record.
    await this.db.call(demoId, { op: 'template', template: template.id, action: 'install', locale: 'en' })
    await this.data.refresh(demoId)
    // Written last: its presence is what says the demo is complete.
    await this.insertInstance(this.pool, demoId, DEMO_OWNER, 'en', true, `${template.id}-v${template.version}`, template)
    return demoId
  }

  /**
   * The rows of an SQL-backed template, the way its app sees them through the SQL API: app scope,
   * one consistent read, numbers as numbers and timestamps as ISO strings.
   */
  async readTables(projectId: string, templateId: TemplateId): Promise<TemplateRows> {
    const template = templateDefinition(templateId)
    if (!template.tables) throw new NotFound('Template version not found')
    await this.schema.ready()
    const meta = await this.pool.query(
      `SELECT p.id, p.owner_id, p.read_only FROM lb_projects p JOIN lb_template_instances t ON t.project_id=p.id
        WHERE p.id=$1 AND t.template_id=$2`,
      [projectId, templateId],
    )
    const project = meta.rows[0]
    if (!project) throw new NotFound('template_project_not_found')
    const ref = { id: String(project.id), owner_id: String(project.owner_id), read_only: bool(project.read_only) }
    const data: TemplateRows = { readOnly: ref.read_only }
    for (const table of template.tables) {
      const result = await this.data.query(ref, `SELECT * FROM "${table}" ORDER BY created_at, id LIMIT 1001`, [], 'app')
      if (result.rows.length > 1000) throw new DomainError('dataset_too_large')
      data[table] = result.rows as Record<string, Cell>[]
    }
    return data
  }

  private async insertProject(c: Queryable, id: string, userId: string, name: string, demo: boolean) {
    await c.query(
      `INSERT INTO lb_projects(id,owner_id,name,ir,ddl,api_token,read_only) VALUES($1,$2,$3,$4,'',$5,$6)`,
      [id, userId, name, JSON.stringify({ ...emptyIR(), appName: name }), demo ? null : 'lb_' + randomId(32), demo],
    )
  }

  private async insertInstance(
    c: Queryable, id: string, userId: string, locale: string, demo: boolean, requestId: string, template: Template,
  ) {
    await c.query(
      `INSERT INTO lb_template_instances(project_id,template_id,version,locale,user_id,request_id,demo,seed_revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, template.id, template.version, locale, userId, requestId, demo, template.seedRevision],
    )
  }

  private async insertApp(c: Queryable, id: string, userId: string, name: string, locale: string, template: Template) {
    await c.query(
      `INSERT INTO lb_apps(id,project_id,name,source_version,runtime_state) VALUES($1,$1,$2,1,'cold')`,
      [id, name],
    )
    const files: AppFile[] = (await template.files()).map((f) =>
      f.path === 'src/template-config.ts' ? { ...f, content: `export const defaultLocale = '${locale}' as const\n` } : f,
    )
    await writeSource(c, id, files)
    const bytes = files.reduce((n, f) => n + Buffer.byteLength(f.content, f.encoding === 'base64' ? 'base64' : 'utf8'), 0)
    await c.query(
      `INSERT INTO lb_storage_files(key,user_id,project_id,category,bytes) VALUES($1,$2,$3,'source',$4)`,
      ['source:' + id, userId, id, bytes],
    )
  }

  /** Removes a template project's rows and its database. */
  private async discard(id: string) {
    await this.pool.query('DELETE FROM lb_app_files WHERE app_id IN (SELECT id FROM lb_apps WHERE project_id=$1)', [id])
    await this.pool.query('DELETE FROM lb_projects WHERE id=$1', [id])
    await this.data.destroy(id)
  }
}
