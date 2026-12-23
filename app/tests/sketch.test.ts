import { describe, expect, test } from 'bun:test'
import type { UIMessage } from 'ai'
import { activePage, mergeSteps, sketchOf } from '../src/lib/sketch'

const call = (type: string, input: unknown, state = 'output-available', output: unknown = { ok: true }) =>
  ({ type, toolCallId: type, state, input, ...(state === 'output-available' ? { output } : {}) })
const turn = (...parts: unknown[]) => ({ id: 'm', role: 'assistant', parts }) as unknown as UIMessage

const pages = [
  { title: 'Customers', file: 'src/pages/CustomersPage.tsx', blocks: [{ type: 'board', labels: ['Lead', 'Won'] }] },
  { title: 'Follow-ups', file: './src/pages/FollowUpsPage.tsx', blocks: [{ type: 'table', title: 'Due', labels: ['Customer', 'Date'] }] },
]
const drawn = call('tool-sketch_app', { pages })
const statuses = (message: UIMessage, live = true, steps?: Parameters<typeof sketchOf>[2]) => sketchOf(message, live, steps)?.pages.map((p) => p.status)

describe('the sketch of an app being written', () => {
  test('half a call is drawn as far as it goes', () => {
    const at = (input: unknown) => sketchOf(turn(call('tool-sketch_app', input, 'input-streaming')), true)!
    expect(at(undefined)).toMatchObject({ drawing: true, ready: false, pages: [] })
    expect(at({ pages: [{}] }).pages).toEqual([])
    expect(at({ pages: [{ title: 'Cust' }] }).pages[0]).toMatchObject({ title: 'Cust', file: '', blocks: [] })
    expect(at({ pages: [{ title: 'Customers', blocks: [{ type: 'tab' }, null] }] }).pages[0].blocks).toEqual([])
    expect(at({ pages: [{ title: 'Customers', blocks: [{ type: 'table', labels: ['Name', null] }] }] }).pages[0].blocks)
      .toEqual([{ type: 'table', title: '', labels: ['Name'] }])
  })

  test('a page follows the file it is written in', () => {
    expect(statuses(turn(drawn))).toEqual(['waiting', 'waiting'])
    const writing = call('tool-write_app_file', { path: 'src/pages/CustomersPage.tsx', content: 'imp' }, 'input-streaming')
    expect(statuses(turn(drawn, writing))).toEqual(['writing', 'waiting'])
    expect(statuses(turn(drawn, { ...writing, state: 'output-available', output: { ok: true } }))).toEqual(['done', 'waiting'])
    expect(statuses(turn(drawn, { ...writing, state: 'output-available', output: { ok: false, error: 'x' } }))).toEqual(['waiting', 'waiting'])
  })

  test('one failed file in a batch does not hold back the others', () => {
    const batch = call('tool-edit_app_files', { files: [{ path: 'src/pages/CustomersPage.tsx' }, { path: 'src/pages/FollowUpsPage.tsx' }] }, 'output-available',
      { ok: false, files: [{ ok: true, path: 'src/pages/CustomersPage.tsx' }, { ok: false, path: 'src/pages/FollowUpsPage.tsx' }] })
    expect(statuses(turn(drawn, batch))).toEqual(['done', 'waiting'])
  })

  test('the coding agent reports by step: writes count, reads do not', () => {
    const building = call('tool-edit_app', { brief: '' }, 'input-available')
    expect(statuses(turn(drawn, building), true, [
      { tool: 'write', path: '/workspace/app/src/pages/CustomersPage.tsx', status: 'done' },
      { tool: 'read', path: 'src/pages/FollowUpsPage.tsx', status: 'done' },
    ])).toEqual(['done', 'waiting'])
    expect(sketchOf(turn(drawn, building), true)!.ready).toBe(false)
    expect(sketchOf(turn(drawn, call('tool-edit_app', {}, 'output-available', { ok: true, previewUrl: 'https://a.test/' })), true)).toMatchObject({ ready: true, previewUrl: 'https://a.test/' })
  })

  test('a page written stays written when a later report no longer mentions it', () => {
    const file = 'src/pages/CustomersPage.tsx'
    let steps = mergeSteps([], [], file)
    expect(steps).toEqual([{ tool: 'write', path: file, status: 'running' }])
    steps = mergeSteps(steps, [{ tool: 'write', path: `/workspace/app/${file}`, status: 'done' }], file)
    expect(steps).toEqual([{ tool: 'write', path: file, status: 'done' }])
    expect(mergeSteps(steps, [{ tool: 'write', status: 'running' }, { tool: 'read', path: file, status: 'running' }])).toEqual(steps)
  })

  test('the app takes over once its preview opened without errors, not before', () => {
    const write = call('tool-write_app_file', { path: 'src/pages/CustomersPage.tsx' })
    const ready = (...parts: unknown[]) => sketchOf(turn(drawn, write, ...parts), true)!.ready
    expect(ready()).toBe(false)
    expect(ready(call('tool-check_app_preview', {}, 'output-available', { ok: false, errors: ['x'] }))).toBe(false)
    expect(ready(call('tool-check_app_preview', {}, 'output-available', { unavailable: 'x' }))).toBe(false)
    // Without an address there is nothing to change over to until the turn lets go of the app.
    expect(ready(call('tool-check_app_preview', {}, 'output-available', { ok: true }))).toBe(false)
    expect(ready(call('tool-check_app_preview', {}, 'output-available', { ok: true, previewUrl: 'https://a.test/' }))).toBe(true)
    expect(ready(call('tool-edit_app_files', { files: [] }, 'output-available', { ok: true, files: [], checks: [{ command: 'bun run typecheck', ok: true }] }))).toBe(false)
    expect(ready(call('tool-edit_app_files', { files: [] }, 'output-available', { ok: true, files: [], checks: [{ command: 'open preview', ok: true, previewUrl: 'https://a.test/' }] }))).toBe(true)
  })

  test('a finished turn hands over to what it wrote, and shows nothing when it wrote nothing', () => {
    expect(sketchOf(turn(drawn), false)).toBeNull()
    expect(sketchOf(turn(drawn, call('tool-write_app_file', { path: 'src/App.tsx' })), false)!.ready).toBe(true)
    expect(sketchOf(turn(call('tool-query', {})), true)).toBeNull()
    expect(sketchOf(undefined, true)).toBeNull()
  })

  test('the page in view is the one being worked on', () => {
    const at = (message: UIMessage) => activePage(sketchOf(message, true)!)
    expect(at(turn({ ...drawn, state: 'input-streaming' }))).toBe(1)
    expect(at(turn(drawn))).toBe(0)
    expect(at(turn(drawn, call('tool-write_app_file', { path: 'src/pages/CustomersPage.tsx' })))).toBe(1)
  })
})
