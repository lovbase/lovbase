import type { ToolUIPart } from 'ai'

/**
 * A finished turn, read off its tool calls: what kinds of thing it did, which files it changed and
 * by how many lines. The transcript folds a turn into one line built from this, so the line has to
 * be right without opening it.
 */

export type Tally = {
  /** Distinct files read. */
  read: number
  /** Distinct files written or edited. */
  edited: number
  searched: number
  sql: number
  schema: number
  commands: number
  builds: number
  other: number
  failed: number
  /** Calls made, the questions to the user left out: those are the conversation, not the work. */
  steps: number
}

type Edit = { find: string; replace: string }
const asObject = (v: unknown): Record<string, any> => (v && typeof v === 'object' ? v as Record<string, any> : {})
const str = (v: unknown) => (typeof v === 'string' ? v : '')

export const isDone = (p: ToolUIPart) => p.state === 'output-available' || p.state === 'output-error'
export const isFailed = (p: ToolUIPart) => {
  if (p.state === 'output-error') return true
  const out = asObject(p.output)
  return p.state === 'output-available' && (!!out.error || out.ok === false)
}

/** Which files a call reads or writes, by what it was asked to do: known before it returns. */
function pathsOf(p: ToolUIPart): string[] {
  const input = asObject(p.input)
  if (Array.isArray(input.files)) return input.files.map((f: unknown) => str(asObject(f).path)).filter(Boolean)
  return str(input.path) ? [input.path] : []
}

export function tally(parts: ToolUIPart[]): Tally {
  const out: Tally = { read: 0, edited: 0, searched: 0, sql: 0, schema: 0, commands: 0, builds: 0, other: 0, failed: 0, steps: 0 }
  const read = new Set<string>(), edited = new Set<string>()
  for (const p of parts) {
    if (p.type === 'tool-ask_user') continue
    out.steps++
    if (isFailed(p)) out.failed++
    switch (p.type) {
      case 'tool-read_app_files': case 'tool-read_app_file': case 'tool-read_reference':
        for (const path of pathsOf(p)) read.add(path)
        break
      case 'tool-edit_app_files': case 'tool-write_app_file': case 'tool-edit_app_file':
        for (const path of pathsOf(p)) edited.add(path)
        break
      case 'tool-copy_reference_files': {
        const o = asObject(p.output)
        const files: unknown[] = Array.isArray(o.files) ? o.files : []
        files.forEach((f, i) => edited.add(typeof f === 'string' ? f : str(asObject(f).path) || `#copy-${p.toolCallId}-${i}`))
        break
      }
      case 'tool-search_app_files': case 'tool-list_app_files': out.searched++; break
      case 'tool-query': if (asObject(p.output).kind === 'ddl') out.schema++; else out.sql++; break
      case 'tool-propose_schema': out.schema++; break
      case 'tool-run_app_command': case 'tool-check_app_preview': out.commands++; break
      case 'tool-edit_app': out.builds++; break
      // Looking before acting: a step, but nothing a summary of the work needs to name.
      case 'tool-get_schema': case 'tool-load_skill': case 'tool-sketch_app': break
      default: out.other++
    }
  }
  out.read = read.size
  out.edited = edited.size
  return out
}

/** Lines a replacement takes out and puts in, the lines both sides share at either end left out. */
export function editCounts(find: string, replace: string): [added: number, removed: number] {
  const a = find.split('\n'), b = replace.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  return [b.length - head - tail, a.length - head - tail]
}

export type FileChange = { path: string; added: number; removed: number }

/** The edits a call asked for, by file. */
export function editsOf(p: ToolUIPart): { path: string; edits: Edit[]; content?: string }[] {
  const input = asObject(p.input)
  switch (p.type) {
    case 'tool-edit_app_files':
      return (Array.isArray(input.files) ? input.files : []).map((f: unknown) => {
        const file = asObject(f)
        const edits = (Array.isArray(file.edits) ? file.edits : []).map((e: unknown) => ({ find: str(asObject(e).find), replace: str(asObject(e).replace) }))
        return { path: str(file.path), edits }
      }).filter((f: { path: string }) => f.path)
    case 'tool-edit_app_file':
      return str(input.path) ? [{ path: input.path, edits: [{ find: str(input.find), replace: str(input.replace) }] }] : []
    case 'tool-write_app_file':
      return str(input.path) ? [{ path: input.path, edits: [], content: str(input.content) }] : []
  }
  return []
}

/**
 * The files a turn changed and by how much, in the order it first touched them. Only what took:
 * a file whose edits failed, or came out the same, is not a change.
 */
export function changedFiles(parts: ToolUIPart[]): FileChange[] {
  const byPath = new Map<string, FileChange>()
  for (const p of parts) {
    if (p.state !== 'output-available') continue
    const out = asObject(p.output)
    if (out.error) continue
    const results: Record<string, any>[] = p.type === 'tool-edit_app_files'
      ? (Array.isArray(out.files) ? out.files.map(asObject) : [])
      : [out]
    for (const file of editsOf(p)) {
      const result = results.find((r) => r.path === file.path) ?? (p.type === 'tool-edit_app_files' ? undefined : out)
      if (!result || result.ok === false || result.error || result.unchanged) continue
      const change = byPath.get(file.path) ?? { path: file.path, added: 0, removed: 0 }
      if (file.content !== undefined) change.added += file.content ? file.content.split('\n').length : 0
      for (const e of file.edits) {
        const [added, removed] = editCounts(e.find, e.replace)
        change.added += added
        change.removed += removed
      }
      byPath.set(file.path, change)
    }
  }
  return [...byPath.values()]
}

export type DiffLine = { kind: 'add' | 'del' | 'same' | 'gap'; text: string }

/** One replacement as diff lines: what went, what came, and a couple of shared lines around it. */
export function diffOf(find: string, replace: string, context = 2): DiffLine[] {
  const a = find.split('\n'), b = replace.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const lines: DiffLine[] = []
  if (head > context) lines.push({ kind: 'gap', text: '' })
  for (const text of a.slice(Math.max(0, head - context), head)) lines.push({ kind: 'same', text })
  for (const text of a.slice(head, a.length - tail)) lines.push({ kind: 'del', text })
  for (const text of b.slice(head, b.length - tail)) lines.push({ kind: 'add', text })
  for (const text of a.slice(a.length - tail, a.length - tail + context)) lines.push({ kind: 'same', text })
  if (tail > context) lines.push({ kind: 'gap', text: '' })
  return lines
}

/**
 * A statement's first line, enough to recognise it by: `CREATE TABLE customers`. The comments above
 * it and the bracket its columns open with are left out.
 */
export function statementOf(sql: string): string {
  const lines = sql.split('\n').map((l) => l.trim()).filter(Boolean)
  const line = (lines.find((l) => !l.startsWith('--')) ?? lines[0] ?? '').replace(/\s*\($/, '')
  return line.length > 120 ? line.slice(0, 120) + '…' : line
}

/** A step's subject, as short as it can be said: the file, the search, the statement, the command. */
export function targetOf(p: ToolUIPart): string {
  const input = asObject(p.input)
  switch (p.type) {
    case 'tool-read_app_files': case 'tool-edit_app_files': {
      const paths = pathsOf(p)
      if (!paths.length) return ''
      return paths.length === 1 ? paths[0] : `${paths[0]} +${paths.length - 1}`
    }
    case 'tool-read_app_file': case 'tool-write_app_file': case 'tool-edit_app_file': case 'tool-read_reference':
      return str(input.path)
    case 'tool-search_app_files': return str(input.query)
    case 'tool-query': return statementOf(str(input.sql))
    case 'tool-run_app_command': return str(input.command)
    case 'tool-load_skill': return str(input.name) || str(asObject(p.output).name)
    case 'tool-fetch_reference': return str(input.url)
    case 'tool-sketch_app':
      return (Array.isArray(input.pages) ? input.pages : []).map((page: unknown) => str(asObject(page).title)).filter(Boolean).join(' · ')
  }
  return ''
}
