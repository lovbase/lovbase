import type { Row, SqlEngine, SqlValue } from '@lovbase/core/projectdb'

/** Durable Object storage as the synchronous SQLite engine core expects. */
export class DurableEngine implements SqlEngine {
  /** What Cloudflare bills for, counted by the cursor itself. */
  private rowsRead = 0
  private rowsWritten = 0
  constructor(private readonly storage: DurableObjectStorage) {}
  exec(sql: string, params: SqlValue[] = []) {
    const cursor = this.storage.sql.exec(sql, ...params.map((p) => (p instanceof Uint8Array ? p.slice().buffer : p)))
    const rows = cursor.toArray().map((r) => {
      for (const [k, v] of Object.entries(r)) if (v instanceof ArrayBuffer) (r as Record<string, unknown>)[k] = new Uint8Array(v)
      return r as Row
    })
    // Final once the cursor is drained, which toArray has done.
    this.rowsRead += cursor.rowsRead
    this.rowsWritten += cursor.rowsWritten
    return { rows, columns: cursor.columnNames }
  }
  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn)
  }
  size() {
    return this.storage.sql.databaseSize
  }
  usage() {
    return { rowsRead: this.rowsRead, rowsWritten: this.rowsWritten }
  }
}
