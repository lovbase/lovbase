import type { SqlEngine } from '../projectdb/database'

// ── Rolling back without BEGIN ──
// A Durable Object's SQLite cannot hold a transaction open across awaits (no BEGIN; only
// `transactionSync`), but the platform's services read, think and write within one transaction.
// The platform database is one object and serves one transaction at a time, so a transaction can
// run as plain auto-committed statements while triggers record how to undo each change. COMMIT
// forgets the record; ROLLBACK replays it backwards. (This is SQLite's own undo/redo recipe.)

const LOG = '_lb_undo'
const STATE = '_lb_undo_state'
const q = (s: string) => `"${s.replace(/"/g, '""')}"`

/** Tables whose changes can be undone: every ordinary table except the log itself. */
function tables(engine: SqlEngine): string[] {
  return engine.exec(
    `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_lb_undo%' AND name NOT LIKE '_cf_%'`,
  ).rows.map((r) => String(r.name))
}

function columns(engine: SqlEngine, table: string): string[] {
  return engine.exec(`PRAGMA table_info(${q(table)})`).rows.map((r) => String(r.name))
}

/**
 * (Re)creates the log and a trigger per table and change. Run after every schema migration: a
 * table added later needs its triggers, and a changed table needs them rebuilt with its columns.
 */
export function installUndo(engine: SqlEngine) {
  engine.exec(`CREATE TABLE IF NOT EXISTS ${LOG} (seq INTEGER PRIMARY KEY, sql TEXT NOT NULL)`)
  engine.exec(`CREATE TABLE IF NOT EXISTS ${STATE} (id INTEGER PRIMARY KEY CHECK (id = 1), active INTEGER NOT NULL DEFAULT 0)`)
  engine.exec(`INSERT OR IGNORE INTO ${STATE} (id, active) VALUES (1, 0)`)
  for (const r of engine.exec(`SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE '_lb_undo_%'`).rows)
    engine.exec(`DROP TRIGGER IF EXISTS ${q(String(r.name))}`)
  const when = `WHEN (SELECT active FROM ${STATE} WHERE id = 1) = 1`
  for (const t of tables(engine)) {
    const cols = columns(engine, t)
    const qt = q(t).replace(/'/g, "''")
    // Every row has a rowid (no WITHOUT ROWID tables here), which is what makes the inverse exact.
    const values = ['rowid', ...cols].map((c) => `quote(OLD.${c === 'rowid' ? 'rowid' : q(c)})`).join(` || ',' || `)
    const sets = cols.map((c) => `'${q(c).replace(/'/g, "''")}=' || quote(OLD.${q(c)})`).join(` || ',' || `)
    engine.exec(`CREATE TRIGGER ${q(`_lb_undo_${t}_i`)} AFTER INSERT ON ${q(t)} ${when} BEGIN
      INSERT INTO ${LOG} (sql) VALUES ('DELETE FROM ${qt} WHERE rowid=' || NEW.rowid); END`)
    engine.exec(`CREATE TRIGGER ${q(`_lb_undo_${t}_d`)} BEFORE DELETE ON ${q(t)} ${when} BEGIN
      INSERT INTO ${LOG} (sql) VALUES ('INSERT INTO ${qt} (rowid,${cols.map((c) => q(c).replace(/'/g, "''")).join(',')}) VALUES (' || ${values} || ')'); END`)
    if (cols.length)
      engine.exec(`CREATE TRIGGER ${q(`_lb_undo_${t}_u`)} BEFORE UPDATE ON ${q(t)} ${when} BEGIN
        INSERT INTO ${LOG} (sql) VALUES ('UPDATE ${qt} SET ' || ${sets} || ' WHERE rowid=' || OLD.rowid); END`)
  }
}

/** From now on, every change is recorded. */
export function startUndo(engine: SqlEngine) {
  engine.exec(`DELETE FROM ${LOG}`)
  engine.exec(`UPDATE ${STATE} SET active = 1 WHERE id = 1`)
}

/** Keep the changes. */
export function commitUndo(engine: SqlEngine) {
  engine.exec(`UPDATE ${STATE} SET active = 0 WHERE id = 1`)
  engine.exec(`DELETE FROM ${LOG}`)
}

/** Put every recorded change back, newest first, atomically. */
export function rollbackUndo(engine: SqlEngine) {
  engine.transaction(() => {
    engine.exec(`UPDATE ${STATE} SET active = 0 WHERE id = 1`)
    // A cascade logs the parent before its children, so replaying backwards inserts children
    // first: foreign keys are checked at the end of the replay, not per statement.
    engine.exec('PRAGMA defer_foreign_keys = ON')
    for (const r of engine.exec(`SELECT sql FROM ${LOG} ORDER BY seq DESC`).rows) engine.exec(String(r.sql))
    engine.exec(`DELETE FROM ${LOG}`)
  })
}

/** Whether a transaction was left open (the object restarted mid-transaction). */
export function undoPending(engine: SqlEngine): boolean {
  const r = engine.exec(`SELECT active FROM ${STATE} WHERE id = 1`).rows[0]
  return Number(r?.active ?? 0) === 1
}
