import { describe, expect, test } from 'bun:test'
import type { ToolUIPart } from 'ai'
import { changedFiles, diffOf, editCounts, tally, targetOf } from '../src/lib/chat-turn'

const call = (type: string, input: unknown, output?: unknown, state = 'output-available'): ToolUIPart =>
  ({ type, toolCallId: Math.random().toString(36).slice(2), state, input, output }) as unknown as ToolUIPart

describe('a finished turn, read off its calls', () => {
  test('counts distinct files read and edited, and the rest by kind', () => {
    const parts = [
      call('tool-read_app_files', { files: [{ path: 'src/App.tsx' }, { path: 'src/lib/a.ts' }] }, { files: [] }),
      call('tool-read_app_file', { path: 'src/App.tsx' }, { content: '' }),
      call('tool-edit_app_files', { files: [{ path: 'src/App.tsx', edits: [{ find: 'a', replace: 'b' }] }] }, { ok: true, files: [{ ok: true, path: 'src/App.tsx' }] }),
      call('tool-query', { sql: 'SELECT 1' }, { kind: 'read', rows: [] }),
      call('tool-query', { sql: 'CREATE TABLE t (id int)' }, { kind: 'ddl' }),
      call('tool-run_app_command', { command: 'bun run typecheck' }, { ok: false }),
      call('tool-get_schema', {}, { ir: { entities: [] } }),
      call('tool-ask_user', { question: '?' }, {}),
    ]
    expect(tally(parts)).toEqual({ read: 2, edited: 1, searched: 0, sql: 1, schema: 1, commands: 1, builds: 0, other: 0, failed: 1, steps: 7 })
  })

  test('a replacement counts only the lines that differ', () => {
    expect(editCounts('a\nb\nc', 'a\nB\nc')).toEqual([1, 1])
    expect(editCounts('a\nc', 'a\nb1\nb2\nc')).toEqual([2, 0])
    expect(editCounts('same', 'same')).toEqual([0, 0])
  })

  test('changed files are what took: failed and unchanged edits are left out', () => {
    const parts = [
      call('tool-edit_app_files', {
        files: [
          { path: 'src/ok.tsx', edits: [{ find: 'x', replace: 'y\nz' }] },
          { path: 'src/bad.tsx', edits: [{ find: 'nope', replace: 'yes' }] },
          { path: 'src/same.tsx', edits: [{ find: 'k', replace: 'k' }] },
        ],
      }, { ok: false, files: [{ ok: true, path: 'src/ok.tsx' }, { ok: false, path: 'src/bad.tsx', error: 'no match' }, { ok: true, path: 'src/same.tsx', unchanged: true }] }),
      call('tool-write_app_file', { path: 'src/new.ts', content: 'one\ntwo\nthree' }, { ok: true, path: 'src/new.ts' }),
      call('tool-edit_app_file', { path: 'src/ok.tsx', find: 'q', replace: '' }, { ok: true, path: 'src/ok.tsx' }),
      call('tool-write_app_file', { path: 'src/running.ts', content: 'x' }, undefined, 'input-available'),
    ]
    expect(changedFiles(parts)).toEqual([
      { path: 'src/ok.tsx', added: 3, removed: 2 },
      { path: 'src/new.ts', added: 3, removed: 0 },
    ])
  })

  test('a diff keeps a little shared context and marks what it skipped', () => {
    expect(diffOf('1\n2\n3\n4\nold\n5', '1\n2\n3\n4\nnew\n5').map((l) => l.kind)).toEqual(['gap', 'same', 'same', 'del', 'add', 'same'])
  })

  test('a step names its subject briefly', () => {
    expect(targetOf(call('tool-edit_app_files', { files: [{ path: 'a.ts', edits: [] }, { path: 'b.ts', edits: [] }] }))).toBe('a.ts +1')
    expect(targetOf(call('tool-query', { sql: 'SELECT *\nFROM t' }))).toBe('SELECT *')
    expect(targetOf(call('tool-query', { sql: '-- people who pay\nCREATE TABLE customers (\n  id int\n)' }))).toBe('CREATE TABLE customers')
    expect(targetOf(call('tool-query', { sql: 'SELECT count(*)' }))).toBe('SELECT count(*)')
    expect(targetOf(call('tool-run_app_command', { command: 'bun run build' }))).toBe('bun run build')
  })
})
