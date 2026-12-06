import { ProjectDatabase, type QueryOptions, type RowUsage } from './database'
import { SqlError } from './sql'
import { TEMPLATE_HANDLERS } from './templates'

// ── The project database's whole surface, as messages ──
// The API sends these to a Durable Object over HTTP in production and hands them to a local file
// in development; both answer through `dispatch`, so there is one implementation of each.

export type DbOp =
  | { op: 'query'; sql: string; params?: unknown[]; scope: QueryOptions['scope']; readOnly?: boolean }
  | { op: 'batch'; statements: { sql: string; params?: unknown[] }[]; scope: QueryOptions['scope']; readOnly?: boolean }
  | { op: 'describe'; counts?: boolean }
  | { op: 'dump' }
  | { op: 'size' }
  | { op: 'template'; template: string; action: 'install'; locale: 'zh' | 'en' }
  | { op: 'template'; template: string; action: 'read'; readOnly?: boolean }
  | { op: 'template'; template: string; action: 'command'; input: unknown; readOnly?: boolean }

/**
 * Every answer carries the database's size, so the caller can keep storage accounting current, and
 * the rows the operation read and wrote, so it can meter the data API. A failed operation reports
 * no usage: it is rolled back, and the caller sees an error rather than a reply.
 */
export type DbReply<T = unknown> = { result: T; size: number; usage?: RowUsage }

export function dispatch(db: ProjectDatabase, m: DbOp): DbReply {
  const before = db.engine.usage?.()
  const result = run(db, m)
  const after = db.engine.usage?.()
  const usage = before && after ? { rowsRead: after.rowsRead - before.rowsRead, rowsWritten: after.rowsWritten - before.rowsWritten } : undefined
  return { result, size: db.size(), ...(usage ? { usage } : {}) }
}

function run(db: ProjectDatabase, m: DbOp): unknown {
  switch (m.op) {
    case 'query': return db.query(m.sql, m.params ?? [], { scope: m.scope, readOnly: m.readOnly })
    case 'batch': return db.batch(m.statements, { scope: m.scope, readOnly: m.readOnly })
    case 'describe': return db.describe({ counts: m.counts ?? true })
    case 'dump': return db.dump()
    case 'size': return null
    case 'template': {
      const t = TEMPLATE_HANDLERS[m.template]
      if (!t) throw new SqlError(`unknown template ${m.template}`, 404)
      if (m.action === 'install') return db.atomic(() => t.install(db, { locale: m.locale, now: new Date() }))
      if (m.action === 'read') {
        if (!t.read) throw new SqlError('not supported', 404)
        return t.read(db, { readOnly: !!m.readOnly })
      }
      if (!t.command) throw new SqlError('not supported', 404)
      if (m.readOnly) throw new SqlError('read_only', 403)
      return db.atomic(() => t.command!(db, m.input))
    }
  }
}
