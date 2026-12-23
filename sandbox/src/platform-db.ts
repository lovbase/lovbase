import { DurableObject } from 'cloudflare:workers'
import { PlatformServer, undoTx, type Reply } from '@lovbase/core/platformdb'
import { DurableEngine } from './durable-engine'

// ── Lovbase's own database ──
// Accounts, projects, billing, sessions: one SQLite-backed Durable Object (the same thing D1 is
// built on), here because the platform's services need what D1 does not offer — a transaction
// that reads, decides and writes across several calls. One transaction holds it at a time; see
// core/src/platformdb.

export type PlatformFailure = { error: string; code?: string }

export class PlatformDb extends DurableObject {
  private readonly server: PlatformServer

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never)
    const engine = new DurableEngine(ctx.storage)
    // A migration adds or changes tables: their undo triggers are rebuilt to match.
    this.server = new PlatformServer(engine, undoTx(engine), { onSchemaChange: () => undoTx(engine) })
  }

  // Failures come back as values: an error thrown across RPC loses its SQLSTATE.
  private async attempt<T>(fn: () => Promise<T> | T): Promise<T | PlatformFailure> {
    try { return await fn() } catch (err) {
      const e = err as { message?: string; code?: string }
      return { error: String(e.message ?? err), code: e.code }
    }
  }

  begin(session: string) { return this.attempt(() => this.server.begin(session)) }
  exec(session: string | null, sql: string, params: unknown[]): Promise<Reply | PlatformFailure> {
    return this.attempt(() => this.server.exec(session, sql, params))
  }
  commit(session: string) { return this.attempt(() => this.server.commit(session)) }
  rollback(session: string) { return this.attempt(() => this.server.rollback(session)) }
  migrate(version: string, statements: string[]) { return this.attempt(() => this.server.migrate(version, statements)) }

  // ── Recovery (operators only, through the sandbox Worker's /platform) ──
  // Durable Object storage keeps 30 days of point-in-time history: that is the backup.

  /** The bookmark for a moment in the last 30 days (now, by default). */
  bookmark(at?: number) {
    return this.attempt(() => at === undefined ? this.ctx.storage.getCurrentBookmark() : this.ctx.storage.getBookmarkForTime(at))
  }

  /** Back to a bookmark. Takes effect when the object restarts, so it restarts itself. */
  async restore(bookmark: string) {
    const r = await this.attempt(() => this.ctx.storage.onNextSessionRestoreBookmark(bookmark))
    if (r && typeof r === 'object' && 'error' in r) return r
    this.ctx.abort('restoring bookmark')
  }
}
