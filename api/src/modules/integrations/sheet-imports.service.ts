import type { WorkspaceId } from '../workspaces/workspace.types'
import { inMemberWorkspace } from '../workspaces/workspaces.service'
import { LimitsService } from '../limits/limits.service'
import { Injectable } from '../../di'
import type { UIMessage } from 'ai'
import { ident } from '@lovbase/core/projectdb'
import { SHEETS_MAX_BYTES, SheetMapping, SheetSource, type SheetSnapshot, type SheetPreview } from '@lovbase/core/sheets'
import type { IR } from '@lovbase/core/ir'
import { InjectPool, type Pool, type PoolClient, type Queryable } from '../../database/pool.provider'
import { bool, decode, json, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { ConfigService } from '../../config/config.service'
import { DomainError, NotFound } from '../../common/errors'
import { randomId } from '../../common/ids'
import type { AppCtx, ProjectCtx } from '../auth/access.service'
import { ProjectDataService } from '../projectdb/project-data.service'
import { JobRepository } from '../jobs/job.repository'
import { JobQueueService } from '../jobs/job-queue.service'
import { LlmService } from '../llm/llm.service'
import { CreditsService } from '../credits/credits.service'
import { ConversationService } from '../projects/conversation.service'
import { ConnectionsService } from './connections.service'
import { ComposioService } from './composio.service'
import { convertSnapshot, defaultMapping } from './sheets'

/** The declared SQLite type for each sheet column type; the schema view maps them back. */
const COLUMN_TYPE = { text: 'TEXT', number: 'NUMERIC', boolean: 'BOOLEAN', date: 'DATE' } as const
/** Durable Objects cap one statement at 100 KB; rows are inlined so wide sheets avoid the bound-parameter cap. */
const STATEMENT_BYTES = 60_000

function literal(v: string | number | boolean | null): string {
  if (v === null) return 'NULL'
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL'
  return `'${v.replace(/'/g, "''")}'`
}

/** The table an import creates. Derived from the import, so a retried import finds its own table. */
const tableFor = (importId: string) => `sheet_${importId.replace(/^si_/, '').toLowerCase().replace(/[^a-z0-9]/g, '')}`

/** A stored import with its JSON columns parsed. */
const importRow = (row: Record<string, unknown>) => decode(row, { json: ['source', 'snapshot', 'mapping', 'base_ir'] }) as unknown as ImportRow

type ImportRow = {
  id: string; project_id: string; app_id: string; user_id: string; connection_id: string | null
  source: SheetSource; snapshot: SheetSnapshot; mapping: SheetMapping; base_ir: IR
  version: number; status: SheetPreview['status']; entity_id: string | null; job_id: string | null
}
@Injectable()
export class SheetImportsService {
  constructor(
    @InjectPool() private readonly pool: Pool, private readonly schema: SchemaService,
    private readonly cfg: ConfigService, private readonly connections: ConnectionsService, private readonly composio: ComposioService,
    private readonly data: ProjectDataService,
    private readonly jobs: JobRepository, private readonly queue: JobQueueService, private readonly llm: LlmService,
    private readonly credits: CreditsService, private readonly conversation: ConversationService, private readonly limits: LimitsService,
  ) {}
  get enabled() { return this.connections.enabled }
  async info(userId: string, projectId: string, url: string, connectionId?: string) {
    const c = await this.connections.active(userId, projectId, this.pool, connectionId)
    return { ...await this.composio.info(userId, c.account_id, c.auth_config_id, url), connection: { id: c.id, label: c.identity || c.label || c.app_name } }
  }
  private async row(userId: string, projectId: string, id: string, db: Queryable = this.pool): Promise<ImportRow> {
    await this.schema.ready()
    const r = await db.query('SELECT * FROM lb_sheet_imports WHERE id = $1 AND project_id = $2 AND user_id = $3', [id, projectId, userId])
    if (!r.rows[0]) throw new NotFound('Import not found.')
    return importRow(r.rows[0])
  }
  private async view(row: ImportRow): Promise<SheetPreview> {
    const job = row.job_id ? await this.jobs.get(row.job_id) : null
    const connection = row.connection_id ? await this.pool.query('SELECT id, identity, label, app_name FROM lb_connections WHERE id = $1 AND user_id = $2', [row.connection_id, row.user_id]) : null
    const c = connection?.rows[0]
    return { ...(c ? { connection: { id: c.id, label: c.identity || c.label || c.app_name } } : {}), id: row.id, version: row.version, appId: row.app_id, source: row.source, mapping: row.mapping,
      headers: row.snapshot.headers, sample: row.snapshot.rows.slice(0, 5).map(r => r.map(v => typeof v === 'string' && v.length > 240 ? v.slice(0, 240) + '…' : v)), rowCount: row.snapshot.rows.length,
      errors: convertSnapshot(row.snapshot, row.mapping).errors, status: row.status, entityId: row.entity_id,
      job: job ? { status: job.status, error: job.error } : null }
  }
  async list(ctx: ProjectCtx) {
    if (!this.enabled) return []
    await this.schema.ready()
    const r = await this.pool.query('SELECT * FROM lb_sheet_imports WHERE project_id = $1 AND user_id = $2 ORDER BY created_at DESC, rowid DESC LIMIT 10', [ctx.project.id, ctx.user.id])
    return Promise.all(r.rows.map(row => this.view(importRow(row))))
  }
  async get(ctx: ProjectCtx, id: string) { return this.view(await this.row(ctx.user.id, ctx.project.id, id)) }
  async prepare(userId: string, projectId: string, appId: string, input: SheetSource) {
    const source = SheetSource.parse(input)
    const c = await this.connections.active(userId, projectId, this.pool, source.connectionId)
    source.connectionId = c.id
    const app = await this.pool.query('SELECT 1 FROM lb_apps WHERE id = $1 AND project_id = $2', [appId, projectId])
    if (!app.rowCount) throw new NotFound('App not found.')
    const { snapshot, title } = await this.composio.read(userId, c.account_id, c.auth_config_id, source)
    if (Buffer.byteLength(JSON.stringify(snapshot)) > SHEETS_MAX_BYTES) throw new DomainError('The snapshot exceeds 10 MiB. Select a smaller range.')
    const client = await this.pool.connect(), id = 'si_' + randomId(20)
    try {
      await client.query('BEGIN')
      const p = await client.query(`SELECT p.ir, p.read_only, p.workspace_id FROM lb_projects p WHERE p.id = $1 AND ${inMemberWorkspace('p', '$2')}`, [projectId, userId])
      if (!p.rows[0] || p.rows[0].read_only) throw new DomainError('This project cannot be changed.')
      // Hold the account and project binding through commit, including when access changed during the read.
      await this.connections.active(userId, projectId, client, c.id)
      await this.limits.assertAccount(p.rows[0].workspace_id, client, Buffer.byteLength(JSON.stringify(snapshot)))
      await client.query(`INSERT INTO lb_sheet_imports(id, project_id, app_id, user_id, connection_id, source, snapshot, mapping, base_ir)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, projectId, appId, userId, c.id, JSON.stringify(source), JSON.stringify(snapshot), JSON.stringify(defaultMapping(snapshot, title)), JSON.stringify(json(p.rows[0].ir))])
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    return this.view(await this.row(userId, projectId, id))
  }
  async update(ctx: ProjectCtx, id: string, version: number, input: SheetMapping) {
    const mapping = SheetMapping.parse(input)
    const row = await this.row(ctx.user.id, ctx.project.id, id)
    if (row.status !== 'preview' || row.version !== version) throw new DomainError('This preview changed or was already confirmed. Refresh it.')
    const r = await this.pool.query(`UPDATE lb_sheet_imports SET mapping = $4, version = version + 1
      WHERE id = $1 AND user_id = $2 AND version = $3 AND status = 'preview' RETURNING *`, [id, ctx.user.id, version, JSON.stringify(mapping)])
    if (!r.rows[0]) throw new DomainError('This preview changed. Refresh it.')
    return this.view(importRow(r.rows[0]))
  }
  async confirm(ctx: AppCtx, id: string, version: number) {
    const row = await this.row(ctx.user.id, ctx.project.id, id)
    if (row.app_id !== ctx.app.id || row.version !== version) throw new DomainError('The app or preview version changed. Refresh it.')
    const previous = row.job_id ? await this.jobs.get(row.job_id) : null
    if (previous && !['failed', 'cancelled', 'interrupted'].includes(previous.status)) return { jobId: previous.id }
    if (convertSnapshot(row.snapshot, row.mapping).errors.length) throw new DomainError('Correct the conversion errors before confirming.')
    if (!await this.llm.configFor({ userId: ctx.user.id, workspaceId: ctx.project.workspace_id })) throw new DomainError('Configure a model before building the app.')
    await this.credits.assert(ctx.project.workspace_id, 'message')
    const messages = await this.conversation.getChat(ctx.project.id) as UIMessage[]
    const message: UIMessage = { id: 'msg_' + randomId(18), role: 'user', parts: [{ type: 'text', text: `Build an interface for the confirmed Google Sheets import “${row.mapping.tableName}”. The worker imports the data before you start. Use the existing imported table; do not re-import or recreate it. Follow the requirements already discussed.` }] }
    const requestId = `sheets:${id}:${version}:${previous?.id ?? 'initial'}`
    const { job } = await this.jobs.createTurn({
      requestId, projectId: ctx.project.id, appId: ctx.app.id, userId: ctx.user.id,
      turn: { appId: ctx.app.id, messages: [...messages, message], importId: id },
    }, async (client, jobId) => {
      const locked = await this.row(ctx.user.id, ctx.project.id, id, client)
      if (locked.version !== version || locked.job_id !== row.job_id) throw new DomainError('This import changed. Refresh it.')
      if (locked.status !== 'imported') {
        const p = await client.query('SELECT read_only FROM lb_projects WHERE id = $1', [ctx.project.id])
        if (!p.rows[0] || p.rows[0].read_only) throw new DomainError('This project cannot be changed.')
        const active = await this.connections.active(ctx.user.id, ctx.project.id, client, locked.connection_id ?? 'disconnected')
        if (active.id !== locked.connection_id) throw new DomainError('The source connection changed. Prepare a new preview.')
      }
      await client.query(`UPDATE lb_sheet_imports SET status = CASE WHEN status = 'imported' THEN status ELSE 'queued' END, job_id = $2 WHERE id = $1`, [id, jobId])
    }).catch(async error => {
      // Two tabs may confirm the same preview concurrently. The winning transaction owns
      // the stable request ID; attach the second reader after its transaction rolled back.
      const existing = await this.jobs.byRequest(requestId)
      if (existing && existing.user_id === ctx.user.id && existing.project_id === ctx.project.id) return { job: existing, created: false }
      throw error
    })
    await this.queue.enqueue(job.id)
    return { jobId: job.id }
  }
  /**
   * Worker-only: the queue contains an authenticated confirmation, never a model-supplied approval.
   * The table and its rows go into the project's database in one all-or-nothing batch. That write
   * goes to another database (a network call on Cloudflare) and refreshes the project's row, so it
   * runs between two short platform transactions: one checks the import is still due, the other
   * re-checks and records it. The table name is derived from the import, so a second run finds the
   * table and only records it.
   */
  async execute(userId: string, projectId: string, appId: string, id: string, jobId: string) {
    await this.schema.ready()
    const due = await this.transaction(db => this.due(db, userId, projectId, appId, id, jobId))
    if (!due) return
    const { row, project } = due
    const mapping = SheetMapping.parse(row.mapping)
    const { rows, errors } = convertSnapshot(row.snapshot, mapping)
    if (errors.length) throw new DomainError(errors.join('\n'))
    const table = tableFor(id)
    // A previous attempt may have written the table and then failed to record it.
    const existing = await this.data.describe(projectId, false)
    if (!existing.tables.some(t => t.name === table)) await this.data.batch(project, this.statements(table, mapping, rows), 'owner')
    await this.transaction(async db => {
      if (!await this.due(db, userId, projectId, appId, id, jobId)) return
      await db.query(`UPDATE lb_sheet_imports SET status = 'imported', entity_id = $2, imported_at = ${NOW} WHERE id = $1`, [id, table])
    })
  }
  /** The import and its project when it is confirmed for this job and not yet imported; null once imported. */
  private async due(db: Queryable, userId: string, projectId: string, appId: string, id: string, jobId: string) {
    const row = await this.row(userId, projectId, id, db)
    if (row.app_id !== appId || row.job_id !== jobId || !['queued', 'imported'].includes(row.status)) throw new DomainError('This import was not confirmed for this task.')
    if (row.status === 'imported') return null
    const p = await db.query(`SELECT p.id, p.workspace_id, p.read_only FROM lb_projects p WHERE p.id = $1 AND ${inMemberWorkspace('p', '$2')}`, [projectId, userId])
    const project = p.rows[0]
    if (!project || bool(project.read_only)) throw new DomainError('This project cannot be changed.')
    await this.assertNotCancelled(db, jobId)
    const active = await this.connections.active(userId, projectId, db, row.connection_id ?? 'disconnected')
    if (active.id !== row.connection_id) throw new DomainError('The source connection was changed or disabled.')
    return { row, project: { id: String(project.id), workspace_id: project.workspace_id as WorkspaceId, read_only: false } }
  }
  private async transaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const out = await fn(client)
      await client.query('COMMIT')
      return out
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }
  private async assertNotCancelled(client: Queryable, jobId: string) {
    const r = await client.query('SELECT cancel_requested_at FROM lb_jobs WHERE id = $1', [jobId])
    if (r.rows[0]?.cancel_requested_at) throw new DomainError('Import cancelled.')
  }
  /** CREATE TABLE, its labels in `_lovbase_meta`, then the rows in statements under the size cap. */
  private statements(table: string, mapping: SheetMapping, rows: (string | number | boolean | null)[][]) {
    const columns = mapping.fields.map((f, i) => ({ name: `col_${i + 1}`, label: f.name, type: COLUMN_TYPE[f.type] }))
    const out: { sql: string; params?: unknown[] }[] = [{
      sql: `CREATE TABLE ${ident(table)} (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
${columns.map(c => `  ${ident(c.name)} ${c.type}`).join(',\n')}
)`,
    }]
    const labels = [{ column: '', label: mapping.tableName }, ...columns.map(c => ({ column: c.name, label: c.label }))]
    out.push(...labels.map(l => ({
      sql: 'INSERT INTO _lovbase_meta (table_name, column_name, label) VALUES ($1, $2, $3)',
      params: [table, l.column, l.label],
    })))
    const head = `INSERT INTO ${ident(table)} (${columns.map(c => ident(c.name)).join(', ')}) VALUES `
    let tuples: string[] = [], bytes = head.length
    for (const values of rows) {
      const tuple = `(${values.map(literal).join(', ')})`
      if (tuples.length && bytes + tuple.length + 1 > STATEMENT_BYTES) {
        out.push({ sql: head + tuples.join(',') })
        tuples = []
        bytes = head.length
      }
      tuples.push(tuple)
      bytes += tuple.length + 1
    }
    if (tuples.length) out.push({ sql: head + tuples.join(',') })
    return out
  }
}
