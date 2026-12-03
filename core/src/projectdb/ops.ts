import { ProjectDatabase, type QueryOptions } from './database'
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

/** Every answer carries the database's size, so the caller can keep storage accounting current. */
export type DbReply<T = unknown> = { result: T; size: number }

export function dispatch(db: ProjectDatabase, m: DbOp): DbReply {
  const result = run(db, m)
  return { result, size: db.size() }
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
