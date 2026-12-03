// ── One SQL statement, read the way SQLite will read it ──
// A small scanner rather than a parser: it only needs to know where string literals, quoted
// identifiers and comments are, so that `$1`, `;` and keywords inside them are left alone.

export type SqlValue = string | number | bigint | null | Uint8Array
export type StatementKind = 'read' | 'write' | 'ddl'

export class SqlError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
    this.name = 'SqlError'
  }
}

type Segment = { code: boolean; text: string }

/** Splits a statement into code and non-code (literal, identifier, comment) segments. */
function segments(sql: string): Segment[] {
  const out: Segment[] = []
  let i = 0, start = 0
  const push = (end: number, code: boolean) => { if (end > start) out.push({ code, text: sql.slice(start, end) }); start = end }
  while (i < sql.length) {
    const c = sql[i]!, next = sql[i + 1]
    const close = c === "'" ? "'" : c === '"' ? '"' : c === '`' ? '`' : c === '[' ? ']' : null
    if (close) {
      push(i, true)
      i++
      while (i < sql.length) {
        if (sql[i] === close) {
          // A doubled quote is an escaped quote, not the end.
          if (close !== ']' && sql[i + 1] === close) { i += 2; continue }
          i++
          break
        }
        i++
      }
      push(i, false)
    } else if (c === '-' && next === '-') {
      push(i, true)
      while (i < sql.length && sql[i] !== '\n') i++
      push(i, false)
    } else if (c === '/' && next === '*') {
      push(i, true)
      const end = sql.indexOf('*/', i + 2)
      i = end < 0 ? sql.length : end + 2
      push(i, false)
    } else i++
  }
  push(sql.length, true)
  return out
}

/** The statement with literals blanked and comments removed: safe to search for keywords. */
export function codeOnly(sql: string): string {
  return segments(sql).map((s) => (s.code ? s.text : s.text.startsWith('--') || s.text.startsWith('/*') ? ' ' : "''")).join('')
}

const FORBIDDEN = new Set(['pragma', 'attach', 'detach', 'begin', 'commit', 'end', 'rollback', 'savepoint', 'release', 'vacuum', 'reindex', 'analyze'])
const READS = new Set(['select', 'values'])
const WRITES = new Set(['insert', 'update', 'delete', 'replace'])
const DDL = new Set(['create', 'alter', 'drop'])

export type Prepared = { text: string; params: SqlValue[]; kind: StatementKind }

/**
 * One statement, ready for SQLite: comments kept, a trailing semicolon dropped, `$n` placeholders
 * rewritten to `?` with the parameters reordered to match, and its kind decided.
 */
export function prepare(raw: string, params: readonly unknown[] = []): Prepared {
  const parts = segments(raw.trim())
  // Trailing semicolons and whitespace end the statement; anything after a `;` is a second one.
  let text = ''
  let ended = false
  for (const s of parts) {
    if (!s.code) {
      const comment = s.text.startsWith('--') || s.text.startsWith('/*')
      if (ended && !comment) throw new SqlError('one statement per request')
      if (!ended) text += s.text
      continue
    }
    for (const ch of s.text) {
      if (ended) {
        if (!/\s|;/.test(ch)) throw new SqlError('one statement per request')
        continue
      }
      if (ch === ';') { ended = true; continue }
      text += ch
    }
  }
  text = text.trim()
  const code = codeOnly(text)
  const words = code.toLowerCase().match(/[a-z_]+/g) ?? []
  const first = words[0] ?? ''
  if (!first) throw new SqlError('empty statement')
  if (FORBIDDEN.has(first)) throw new SqlError(`${first.toUpperCase()} is not allowed here`)

  let kind: StatementKind
  if (READS.has(first)) kind = 'read'
  else if (WRITES.has(first)) kind = 'write'
  else if (DDL.has(first)) kind = 'ddl'
  else if (first === 'with') kind = topLevelWrite(code) ? 'write' : 'read'
  else throw new SqlError(`${first.toUpperCase()} statements are not supported`)

  const { text: bound, params: ordered } = bind(text, params)
  return { text: bound, params: ordered, kind }
}

/** A `WITH … DELETE` is a write: look for a DML keyword outside every parenthesis. */
function topLevelWrite(code: string): boolean {
  let depth = 0
  for (const m of code.toLowerCase().matchAll(/[()]|[a-z_]+/g)) {
    if (m[0] === '(') depth++
    else if (m[0] === ')') depth--
    else if (depth === 0 && WRITES.has(m[0])) return true
  }
  return false
}

/**
 * `$1`-style placeholders (what generated apps and the agent write, Postgres habit) become `?`
 * with the parameters in order of appearance, so a reused `$1` works too. Statements that use
 * `?` already are passed through.
 */
export function bind(text: string, params: readonly unknown[]): { text: string; params: SqlValue[] } {
  const out: SqlValue[] = []
  let dollar = false
  const rewritten = segments(text).map((s) => {
    if (!s.code) return s.text
    return s.text.replace(/\$(\d+)/g, (_, n: string) => {
      const i = Number(n) - 1
      if (i < 0 || i >= params.length) throw new SqlError(`missing value for $${n}`)
      dollar = true
      out.push(toSql(params[i]))
      return '?'
    })
  }).join('')
  return dollar ? { text: rewritten, params: out } : { text, params: params.map(toSql) }
}

/** JavaScript values as SQLite stores them. */
export function toSql(v: unknown): SqlValue {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' || typeof v === 'bigint' || v instanceof Uint8Array) return v
  if (v instanceof Date) return v.toISOString()
  return JSON.stringify(v)
}

/** Identifiers are quoted, never interpolated raw. */
export const ident = (name: string) => `"${name.replace(/"/g, '""')}"`
