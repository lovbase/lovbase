import { LimitsService } from '../limits/limits.service'
import { effectivePlan } from '@lovbase/core/billing'
import type { UserCtx } from '../auth/access.service'
import { Injectable } from '../../di'
import { emptyIR } from '@lovbase/core/ir'
import { DEFAULT_APP_NAME } from '../apps/apps.service'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { bool, date, json, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { ProjectDataService } from '../projectdb/project-data.service'
import { randomId } from '../../common/ids'
import { planOf } from '@lovbase/core/plans'
import { PlanLimit } from '../../common/errors'
import { NotFound } from '../../common/errors'
import type { LogEntry, Project } from './project.types'

/**
 * A `lb_projects` row as the rest of the platform reads it: `ir` parsed, flags as booleans, times
 * as Dates (what Postgres used to hand back). Every query that returns project rows goes through this.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toProject(row: any): Project {
  return {
    ...row,
    ir: json(row.ir),
    read_only: bool(row.read_only),
    starred: bool(row.starred),
    created_at: date(row.created_at)!,
    updated_at: date(row.updated_at)!,
  }
}

@Injectable()
export class ProjectsService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly data: ProjectDataService,
    private readonly limits: LimitsService,
  ) {}

  async createFor(ctx: UserCtx): Promise<Project> {
    return this.create(ctx.user.id)
  }

  /** Creates the row. Its database comes into being on first use. Owner quota checks share this transaction. */
  async create(ownerId: string, fixedId?: string): Promise<Project> {
    await this.schema.ready()
    const id = fixedId ?? 'a' + randomId(11)
    const client = await this.pool.connect()
    let project: Project
    try {
      // Transactions on the platform database run one at a time, so the count below cannot race
      // another creation by the same owner.
      await client.query('BEGIN')
      const account = await client.query('SELECT * FROM "user" WHERE id=$1', [ownerId])
      const count = await client.query('SELECT count(*) n FROM lb_projects WHERE owner_id=$1', [ownerId])
      const cap = planOf(effectivePlan(account.rows[0] ?? { plan: 'free' })).projects
      if (cap !== null && count.rows[0].n >= cap) throw new PlanLimit('Project limit reached')
      await this.limits.lock(client,ownerId)
      await this.limits.assertAccount(ownerId,client)
      const r = await client.query(
        `INSERT INTO lb_projects (id, owner_id, ir, api_token) VALUES ($1, $2, $3, $4) RETURNING *`,
        [id, ownerId, JSON.stringify(emptyIR()), 'lb_' + randomId(32)])
      await client.query(`INSERT INTO lb_apps (id, project_id, name) VALUES ($1, $1, $2)`, [id, DEFAULT_APP_NAME])
      // New apps are for signed-in members until the owner makes them public (AppMembersService).
      await client.query(`INSERT INTO lb_app_access (project_id, mode) VALUES ($1, 'members')`, [id])
      await client.query('COMMIT')
      project = toProject(r.rows[0])
    } catch (e) {
      await client.query('ROLLBACK')
      throw e
    } finally { client.release() }
    return project
  }

  /** The display name. Set by the modeler from the IR, or by `NamingService` on the first turn. */
  async setName(projectId: string, name: string) {
    await this.pool.query(`UPDATE lb_projects SET name = $2, updated_at = ${NOW} WHERE id = $1`, [projectId, name])
  }

  /**
   * The project list, each row carrying the app whose cover represents it — the one photographed
   * most recently. Joined on `cover_at`, not `published_at`: publishing is what triggers a
   * photograph, but it can fail, and anything published before covers existed never had one. A
   * lateral join rather than a query per card, and no guessing: a card that guesses is a 404.
   */
  async listFor(ownerId: string): Promise<(Project & { cover_app_id: string | null; cover_at: Date | null })[]> {
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT p.*, a.id AS cover_app_id, a.cover_at
         FROM lb_projects p
         LEFT JOIN lb_apps a ON a.id = (
           SELECT id FROM lb_apps
            WHERE project_id = p.id AND cover_at IS NOT NULL
            ORDER BY cover_at DESC LIMIT 1
         )
        WHERE p.owner_id = $1
        ORDER BY p.updated_at DESC`, [ownerId])
    return r.rows.map((row) => Object.assign(toProject(row), { cover_app_id: (row.cover_app_id as string | null) ?? null, cover_at: date(row.cover_at) }))
  }

  async find(id: string): Promise<Project | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_projects WHERE id = $1`, [id])
    return r.rows[0] ? toProject(r.rows[0]) : null
  }

  async get(id: string): Promise<Project> {
    const p = await this.find(id)
    if (!p) throw new NotFound('Project not found')
    return p
  }

  /** Backfill for projects created before api tokens existed. */
  async ensureApiToken(p: Project): Promise<Project> {
    if (p.api_token) return p
    const token = 'lb_' + randomId(32)
    await this.pool.query(`UPDATE lb_projects SET api_token = $2 WHERE id = $1 AND api_token IS NULL`, [p.id, token])
    return { ...p, api_token: token }
  }

  async findByApiToken(token: string): Promise<Project | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_projects WHERE api_token = $1`, [token])
    return r.rows[0] ? toProject(r.rows[0]) : null
  }

  async findByShareToken(token: string): Promise<Project | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_projects WHERE share_token = $1`, [token])
    return r.rows[0] ? toProject(r.rows[0]) : null
  }

  async setReadOnly(id: string, readOnly: boolean) {
    await this.pool.query(`UPDATE lb_projects SET read_only = $2 WHERE id = $1`, [id, readOnly])
  }

  async setShareToken(id: string, token: string | null) {
    await this.pool.query(`UPDATE lb_projects SET share_token = $2 WHERE id = $1`, [id, token])
  }

  /** Drops the rows, then the project's database. Containers are reclaimed by the caller first. */
  async remove(id: string) {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`DELETE FROM lb_app_files WHERE app_id IN (SELECT id FROM lb_apps WHERE project_id = $1)`, [id])
      await client.query(`DELETE FROM lb_projects WHERE id = $1`, [id])
      await client.query('COMMIT')
    } catch (e) {
      await client.query('ROLLBACK')
      throw e
    } finally {
      client.release()
    }
    // After the rows: a database without a project is unreachable; a project without its
    // database would show an app with no data.
    await this.data.destroy(id)
  }

  async log(projectId: string, role: string, content: unknown) {
    await this.pool.query(`INSERT INTO lb_log (project_id, role, content) VALUES ($1, $2, $3)`,
      [projectId, role, JSON.stringify(content)])
  }

  async history(projectId: string): Promise<LogEntry[]> {
    const r = await this.pool.query(
      `SELECT id, role, content, created_at FROM lb_log WHERE project_id = $1 ORDER BY id ASC LIMIT 500`, [projectId])
    return r.rows.map((row) => Object.assign(row, { content: json(row.content) }) as LogEntry)
  }
}
