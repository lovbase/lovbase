import type { SqlEngine } from '../projectdb/database'

// ── A run's live recording ──
// While an agent turn runs, every UI chunk it streams is recorded so a browser that reconnects
// (or a second tab) can replay the run from the start and follow it live. Entries are numbered:
// 1 is `start`, chunks follow, the last is `end`. Writes are idempotent by number (a retried write
// with the same content is a no-op), gaps and writes after `end` are refused, and a recording has
// a byte cap and an expiry. Synchronous over a SQLite engine: one Durable Object per run on
// Cloudflare, an in-memory database locally.

export type RunChunk = { id: string; kind: string; chunk: string }

export class RunLogError extends Error {}

export class RunLog {
  constructor(private readonly engine: SqlEngine) {
    engine.exec(`CREATE TABLE IF NOT EXISTS run_chunks (run_id TEXT NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL, chunk TEXT NOT NULL, total INTEGER NOT NULL, PRIMARY KEY (run_id, n))`)
    engine.exec(`CREATE TABLE IF NOT EXISTS run_expiry (run_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`)
  }

  private expired(runId: string, now: number) {
    const r = this.engine.exec('SELECT expires_at FROM run_expiry WHERE run_id = ?', [runId]).rows[0]
    if (r && Number(r.expires_at) <= now) { this.discard(runId); return true }
    return !r
  }

  write(runId: string, n: number, kind: string, chunk: string, opts: { ttlMs: number; maxBytes: number; now?: number }) {
    const now = opts.now ?? Date.now()
    return this.engine.transaction(() => {
      this.expired(runId, now)
      const existing = this.engine.exec('SELECT kind, chunk FROM run_chunks WHERE run_id = ? AND n = ?', [runId, n]).rows[0]
      if (existing) {
        if (existing.kind !== kind || existing.chunk !== chunk) throw new RunLogError('conflicting chunk')
        this.extend(runId, now + opts.ttlMs)
        return
      }
      const last = this.engine.exec('SELECT n, kind, total FROM run_chunks WHERE run_id = ? ORDER BY n DESC LIMIT 1', [runId]).rows[0]
      let total = new TextEncoder().encode(chunk).length
      if (kind === 'start') {
        if (last) throw new RunLogError('run already exists')
      } else {
        if (!last) throw new RunLogError('run expired')
        if (Number(last.n) !== n - 1) throw new RunLogError('chunk sequence gap')
        if (last.kind === 'end') throw new RunLogError('run already ended')
        total += Number(last.total)
      }
      if (total > opts.maxBytes) throw new RunLogError('run recording exceeds byte limit')
      this.engine.exec('INSERT INTO run_chunks (run_id, n, kind, chunk, total) VALUES (?, ?, ?, ?, ?)', [runId, n, kind, chunk, total])
      this.extend(runId, now + opts.ttlMs)
    })
  }

  private extend(runId: string, until: number) {
    this.engine.exec('INSERT INTO run_expiry (run_id, expires_at) VALUES (?, ?) ON CONFLICT (run_id) DO UPDATE SET expires_at = excluded.expires_at', [runId, until])
  }

  /** Keeps a recording alive; false when it has already expired. */
  touch(runId: string, ttlMs: number, now = Date.now()): boolean {
    if (this.expired(runId, now)) return false
    this.extend(runId, now + ttlMs)
    return true
  }

  discard(runId: string) {
    this.engine.exec('DELETE FROM run_chunks WHERE run_id = ?', [runId])
    this.engine.exec('DELETE FROM run_expiry WHERE run_id = ?', [runId])
  }

  available(runId: string, now = Date.now()): boolean {
    if (this.expired(runId, now)) return false
    const first = this.engine.exec('SELECT kind FROM run_chunks WHERE run_id = ? AND n = 1', [runId]).rows[0]
    return first?.kind === 'start'
  }

  /** Entries after `cursor` (an entry id such as `"7-0"`, or `"0"` for the beginning). */
  read(runId: string, cursor: string, count = 64, now = Date.now()): RunChunk[] {
    if (this.expired(runId, now)) return []
    const after = Number(cursor.split('-')[0]) || 0
    return this.engine.exec('SELECT n, kind, chunk FROM run_chunks WHERE run_id = ? AND n > ? ORDER BY n LIMIT ?', [runId, after, count])
      .rows.map((r) => ({ id: `${r.n}-0`, kind: String(r.kind), chunk: String(r.chunk) }))
  }

  /** Expired recordings, removed. Returns the earliest remaining expiry, if any. */
  sweep(now = Date.now()): number | null {
    for (const r of this.engine.exec('SELECT run_id FROM run_expiry WHERE expires_at <= ?', [now]).rows) this.discard(String(r.run_id))
    const next = this.engine.exec('SELECT min(expires_at) AS t FROM run_expiry').rows[0]?.t
    return next == null ? null : Number(next)
  }
}
