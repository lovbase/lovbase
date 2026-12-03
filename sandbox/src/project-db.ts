import { DurableObject } from 'cloudflare:workers'
import { ProjectDatabase, dispatch, type DbOp, type DbReply, type Row, type SqlEngine, type SqlValue } from '@lovbase/core/projectdb'

// ── One project's database ──
// A SQLite-backed Durable Object per project. Lovbase's API sends it `DbOp` messages; everything
// that touches the data runs here, next to it, as one synchronous transaction.

/** Durable Object storage as the engine `ProjectDatabase` expects. */
class DurableEngine implements SqlEngine {
  constructor(private readonly storage: DurableObjectStorage) {}
  exec(sql: string, params: SqlValue[] = []) {
    const cursor = this.storage.sql.exec(sql, ...params.map((p) => (p instanceof Uint8Array ? p.slice().buffer : p)))
    const rows = cursor.toArray().map((r) => {
      for (const [k, v] of Object.entries(r)) if (v instanceof ArrayBuffer) (r as Record<string, unknown>)[k] = new Uint8Array(v)
      return r as Row
    })
    return { rows, columns: cursor.columnNames }
  }
  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn)
  }
  size() {
    return this.storage.sql.databaseSize
  }
}

export class ProjectDb extends DurableObject {
  private readonly db: ProjectDatabase

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never)
    this.db = new ProjectDatabase(new DurableEngine(ctx.storage))
  }

  /** Failures come back as values: an error thrown across RPC loses its status. */
  call(op: DbOp): DbReply | { error: string; status: number } {
    try { return dispatch(this.db, op) }
    catch (err) {
      const e = err as { message?: string; status?: unknown }
      return { error: String(e.message ?? err), status: typeof e.status === 'number' ? e.status : 500 }
    }
  }

  /** A point to come back to: taken before every schema change so it can be undone. */
  async bookmark(): Promise<string> {
    return this.ctx.storage.getCurrentBookmark()
  }

  /**
   * Back to a bookmark (point-in-time recovery, the last 30 days). Takes effect when the object
   * restarts, so it restarts itself; the next request sees the restored database.
   */
  async restore(bookmark: string): Promise<void> {
    await this.ctx.storage.onNextSessionRestoreBookmark(bookmark)
    this.ctx.abort('restoring bookmark')
  }

  /** The project is gone: drop everything, including the object's own storage. */
  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAll()
  }
}
