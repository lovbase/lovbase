import { Injectable } from '../../di'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { Forbidden, SqlError } from '../../common/errors'
import { LimitsService } from '../limits/limits.service'
import { DataUsageService } from '../limits/data-usage.service'
import { ProjectDbService } from './project-db.service'
import {
  codeOnly, prepare, SqlError as CoreSqlError,
  type DbOp, type DbReply, type Description, type Scope, type SqlResult, type StatementKind,
} from '@lovbase/core/projectdb'
import type { Project } from '../projects/project.types'

type ProjectRef = Pick<Project, 'id' | 'workspace_id' | 'read_only'>

/**
 * `metered`: the call came in through the public data API (a generated app, a share link, an
 * outside agent), so it counts toward the owner's monthly allowance and is refused past it. The
 * owner's own screens and the agent are not metered: building is paid for in credits.
 */
export type CallOptions = { metered?: boolean }

/** A statement's kind, decided before it is sent anywhere — quota and undo depend on it. */
function kindOf(sql: string, params: readonly unknown[] = []): StatementKind {
  try { return prepare(sql, params).kind }
  catch (err) { throw err instanceof CoreSqlError ? new SqlError(err.message, err.status) : err }
}
const touchesMeta = (sql: string) => /\b_lovbase_meta\b/i.test(codeOnly(sql))
const isDelete = (sql: string) => /^\s*delete\b/i.test(codeOnly(sql))

/**
 * Lovbase's rules around each project's own database: read-only projects stay read-only, writes
 * are refused once the account is over its storage quota, every schema change can be undone, and
 * the description the rest of the platform reads (`lb_projects.ir` / `ddl`) follows the database.
 */
@Injectable()
export class ProjectDataService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly db: ProjectDbService,
    private readonly limits: LimitsService,
    private readonly usage: DataUsageService,
  ) {}

  /** What a statement would do (`read`, `write` or `ddl`), without running it. */
  kindOf(sql: string, params: readonly unknown[] = []): StatementKind {
    return kindOf(sql, params)
  }

  /** One statement. Owners (and the agent) may change the schema; apps may only touch rows. */
  async query(project: ProjectRef, sql: string, params: readonly unknown[], scope: Scope, opts: CallOptions = {}): Promise<SqlResult & { bookmark?: string }> {
    const kind = kindOf(sql, params)
    await this.beforeWrite(project, [kind], isDelete(sql))
    const bookmark = kind === 'ddl' ? await this.db.bookmark(project.id) : undefined
    const r = await this.call<SqlResult>(project, {
      op: 'query', sql, params: [...params], scope, readOnly: !!project.read_only,
    }, opts)
    await this.afterWrite(project, [kind], r.size, kind === 'ddl' || (kind === 'write' && touchesMeta(sql)))
    return bookmark ? { ...r.result, bookmark } : r.result
  }

  /** Several statements, all or nothing. */
  async batch(project: ProjectRef, statements: { sql: string; params?: unknown[] }[], scope: Scope, opts: CallOptions = {}) {
    const kinds = statements.map((s) => kindOf(s.sql, s.params))
    await this.beforeWrite(project, kinds, statements.every((s) => isDelete(s.sql)))
    const ddl = kinds.includes('ddl')
    const bookmark = ddl ? await this.db.bookmark(project.id) : undefined
    const r = await this.call<{ affected: number }>(project, {
      op: 'batch', statements, scope, readOnly: !!project.read_only,
    }, opts)
    await this.afterWrite(project, kinds, r.size, ddl || statements.some((s) => touchesMeta(s.sql)))
    return { affected: r.result.affected, ...(bookmark ? { bookmark } : {}) }
  }

  /** Back to the moment before a schema change. */
  async undo(project: ProjectRef, bookmark: string) {
    if (project.read_only) throw new Forbidden('read_only')
    await this.db.restore(project.id, bookmark)
    const { size } = await this.db.call(project.id, { op: 'size' })
    await this.afterWrite(project, ['ddl'], size, true)
  }

  /** Tables and columns with row counts, straight from the database. */
  async describe(projectId: string, counts = true): Promise<Description> {
    return (await this.db.call<Description>(projectId, { op: 'describe', counts })).result
  }

  /**
   * Re-read the schema into `lb_projects.ir` and `.ddl` — the description everything else reads
   * (generated apps' `schema()`, the agent's snapshot, the preview), so none of them pays a round
   * trip to the database for it.
   */
  async refresh(projectId: string): Promise<{ entities: Description['entities']; ddl: string }> {
    const { entities, ddl } = await this.describe(projectId, false)
    await this.schema.ready()
    await this.pool.query(
      `UPDATE lb_projects
          SET ir = json_object('version', 1, 'appName', name, 'entities', json($2)), ddl = $3, updated_at = ${NOW}
        WHERE id = $1`,
      [projectId, JSON.stringify(entities), ddl],
    )
    return { entities, ddl }
  }

  /** A template's own operations (install, read its dataset, run a command). */
  async template<T = unknown>(project: ProjectRef, template: string, action: 'read', opts?: CallOptions): Promise<T>
  async template<T = unknown>(project: ProjectRef, template: string, action: 'command', input: unknown, opts?: CallOptions): Promise<T>
  async template<T = unknown>(project: ProjectRef, template: string, action: 'install', locale: 'zh' | 'en'): Promise<T>
  async template<T = unknown>(project: ProjectRef, template: string, action: 'read' | 'command' | 'install', arg?: unknown, more?: CallOptions): Promise<T> {
    const readOnly = !!project.read_only
    if (action === 'read') return (await this.call<T>(project, { op: 'template', template, action, readOnly }, (arg as CallOptions | undefined) ?? {})).result
    if (action === 'command') {
      await this.beforeWrite(project, ['write'], false)
      const r = await this.call<T>(project, { op: 'template', template, action, input: arg, readOnly }, more ?? {})
      await this.afterWrite(project, ['write'], r.size, false)
      return r.result
    }
    // Installing is how a template project begins, demos included: not subject to read-only.
    const r = await this.db.call<T>(project.id, { op: 'template', template, action, locale: arg as 'zh' | 'en' })
    await this.recordSize(project, r.size)
    await this.refresh(project.id)
    return r.result
  }

  /** The whole database as SQL text. */
  async dump(projectId: string): Promise<string> {
    return (await this.db.call<string>(projectId, { op: 'dump' })).result
  }

  /** The project is being deleted. */
  async destroy(projectId: string) {
    await this.db.destroy(projectId)
    await this.limits.forget(sizeKey(projectId))
  }

  /** A call to the project's database, counted against the owner's allowance when metered. */
  private async call<T>(project: ProjectRef, op: DbOp, opts: CallOptions): Promise<DbReply<T>> {
    if (!opts.metered) return this.db.call<T>(project.id, op)
    await this.usage.assertWithin(project.workspace_id)
    let reply: DbReply<T> | undefined
    try {
      reply = await this.db.call<T>(project.id, op)
      return reply
    } finally {
      await this.usage.record(project.workspace_id, reply?.usage)
    }
  }

  private async beforeWrite(project: ProjectRef, kinds: StatementKind[], deletesOnly: boolean) {
    if (kinds.every((k) => k === 'read')) return
    if (project.read_only) throw new Forbidden('read_only')
    // Deleting is how one gets back under the quota, so a pure delete is never refused for it.
    if (!deletesOnly) await this.limits.assertAccount(project.workspace_id)
  }

  private async afterWrite(project: ProjectRef, kinds: StatementKind[], size: number, schemaChanged: boolean) {
    if (kinds.every((k) => k === 'read')) return
    await this.recordSize(project, size)
    if (schemaChanged) await this.refresh(project.id)
  }

  /** The database's size counts toward the owner's storage like any other file. */
  private async recordSize(project: ProjectRef, bytes: number) {
    await this.schema.ready()
    await this.pool.query(
      `INSERT INTO lb_storage_files(key, workspace_id, project_id, category, bytes) VALUES ($1, $2, $3, 'database', $4)
       ON CONFLICT (key) DO UPDATE SET bytes = EXCLUDED.bytes, updated_at = ${NOW}`,
      [sizeKey(project.id), project.workspace_id, project.id, bytes],
    )
  }
}

const sizeKey = (projectId: string) => `database:${projectId}`
