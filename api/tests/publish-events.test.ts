import 'reflect-metadata'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Container } from '../src/di'
import { AccessService } from '../src/modules/auth/access.service'
import { EventsService } from '../src/common/events.service'
import { JobRepository } from '../src/modules/jobs/job.repository'
import { ConversationService } from '../src/modules/projects/conversation.service'
import { SandboxService } from '../src/modules/sandbox/sandbox.service'
import { eventsRoutes } from '../src/common/events.routes'
import type { LovbaseEvent } from '../src/common/events.service'
import type { JobRow } from '../src/modules/jobs/job.types'
import { publishState } from '../src/modules/jobs/publish-state'


const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const row = (status: JobRow['status'] = 'running') => ({
  id: 'publish-1', app_id: 'app', project_id: 'project', created_at: new Date(1000),
  status, error: null, result: { files: 72 }, input: { operation: 'publish' },
} as JobRow)

function fixture() {
  let current: JobRow | null = row()
  let read: () => Promise<JobRow | null> = async () => current
  let listener: ((event: LovbaseEvent) => void) | undefined
  let reads = 0, unsubscribed = 0
  const topics: string[][] = []
  const access = {
    requireUser: async () => ({ user: { id: 'user' } }),
    requireApp: async (_headers: unknown, projectId: string, appId: string) => {
      if (projectId !== 'project' || appId !== 'app') throw Error('not found')
      return { app: { id: appId } }
    },
  }
  const unused = new Proxy({}, { get() { throw Error('publish stream must not load chat or sandbox') } })
  const c = new Container()
    .provide(AccessService, () => access as any)
    .provide(EventsService, () => ({
      subscribe: (next: string[], fn: typeof listener) => {
        topics.push(next); listener = fn
        return () => { listener = undefined; unsubscribed++ }
      },
    }) as any)
    .provide(JobRepository, () => ({ latestPublish: async (appId: string) => { expect(appId).toBe('app'); reads++; return read() } }) as any)
    .provide(ConversationService, () => unused as any)
    .provide(SandboxService, () => unused as any)
  const app = new Hono().route('/api/events', eventsRoutes(c))
  const connect = () => {
    const abort = new AbortController()
    const chunks: string[] = []
    const res = { code: 0, contentType: '', ended: false }
    /** Resolves once the stream has sent its first snapshot, or finished without one. */
    const start = async (projectId = 'project', appId = 'app') => {
      const r = await app.request(`/api/events?scope=publish&projectId=${projectId}&appId=${appId}`, { signal: abort.signal })
      res.code = r.status
      res.contentType = r.headers.get('content-type') ?? ''
      if (r.status !== 200 || !r.body) { res.ended = true; return }
      const reader = r.body.getReader(), decoder = new TextDecoder()
      let buffer = ''
      void (async () => {
        for (;;) {
          const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
          if (done) { res.ended = true; return }
          buffer += decoder.decode(value, { stream: true })
          let end: number
          while ((end = buffer.indexOf('\n\n')) >= 0) { chunks.push(buffer.slice(0, end + 2)); buffer = buffer.slice(end + 2) }
        }
      })()
      while (!res.ended && !chunks.some(c => c.startsWith('event: snapshot'))) await tick()
    }
    return { res, chunks, close: () => abort.abort(), start,
      snapshots: () => chunks.filter(c => c.startsWith('event: snapshot')).map(c => JSON.parse(c.split('data: ')[1]!)),
    }
  }
  return { connect, access, topics, set: (value: JobRow | null) => { current = value },
    setRead: (fn: typeof read) => { read = fn }, reads: () => reads, unsubscribed: () => unsubscribed,
    emit: (type = 'snapshot', payload: unknown = { jobId: 'publish-1', operation: 'publish' }) =>
      listener?.({ topic: 'app:app', type, payload }),
  }
}

test('publish SSE sends only a scoped durable snapshot, then success and failure updates', async () => {
  const f = fixture(), stream = f.connect()
  try {
    await stream.start()
    expect(stream.res.code).toBe(200)
    expect(stream.res.contentType).toBe('text/event-stream')
    expect(f.topics).toEqual([['app:app']])
    expect(stream.snapshots()).toEqual([{ task: publishState(row()) }])
    f.emit('activity', { jsonl: 'ignore' })
    f.emit('snapshot', { jobId: 'other', operation: 'build' })
    await tick()
    expect(f.reads()).toBe(1)
    f.set(row('succeeded')); f.emit(); await tick()
    expect(stream.snapshots().at(-1)?.task).toMatchObject({ status: 'succeeded', files: 72, createdAt: 1000 })
    f.set({ ...row('failed'), id: 'publish-2', error: 'Build failed' }); f.emit(); await tick()
    expect(stream.snapshots().at(-1)?.task).toMatchObject({ id: 'publish-2', status: 'failed', error: 'Build failed' })
  } finally { stream.close() }
  expect(f.unsubscribed()).toBe(1)
})

test('first visit can have no publication; reconnect recovers completion missed while disconnected', async () => {
  const f = fixture(), first = f.connect()
  f.set(null)
  await first.start()
  expect(first.snapshots()).toEqual([{ task: null }])
  first.close()
  f.set(row('succeeded')); f.emit(); await tick()
  expect(f.reads()).toBe(1)
  const reopened = f.connect()
  try {
    await reopened.start()
    expect(reopened.snapshots()).toEqual([{ task: publishState(row('succeeded')) }])
    // Legacy workers do not yet include operation on the event hint.
    f.emit('snapshot', { jobId: 'publish-1' }); await tick()
    expect(f.reads()).toBe(3)
  } finally { reopened.close() }
})

test('events during initial hydration are not lost, and slower reads cannot overwrite newer events', async () => {
  const f = fixture(), stream = f.connect()
  let release!: (value: JobRow) => void
  f.setRead(() => new Promise(resolve => { release = resolve }))
  const opened = stream.start()
  await tick()
  f.emit()
  f.setRead(async () => row('succeeded'))
  release(row('running'))
  try {
    await opened; await tick()
    expect(stream.snapshots().at(-1)?.task.status).toBe('succeeded')
    f.setRead(() => new Promise(resolve => { release = resolve }))
    f.emit()
    f.setRead(async () => row('failed')); f.emit(); await tick()
    release(row('running')); await tick()
    expect(stream.snapshots().at(-1)?.task.status).toBe('failed')
  } finally { stream.close() }
})

test('publish SSE enforces user, project and app access before subscribing or reading', async () => {
  const f = fixture()
  for (const [projectId, appId, status] of [['', 'app', 400], ['project', '', 400], ['other', 'app', 404], ['project', 'other', 404]] as const) {
    const stream = f.connect()
    await stream.start(projectId, appId)
    expect(stream.res.code).toBe(status)
  }
  f.access.requireUser = async () => { throw Error('signed out') }
  const stream = f.connect(); await stream.start()
  expect(stream.res.code).toBe(401)
  expect(f.topics).toEqual([])
  expect(f.reads()).toBe(0)
})

test('failed initial reads close the stream and release subscriptions for native reconnect', async () => {
  const f = fixture(), stream = f.connect()
  f.setRead(async () => { throw Error('database unavailable') })
  await stream.start()
  expect(stream.res.ended).toBe(true)
  expect(f.unsubscribed()).toBe(1)
})
