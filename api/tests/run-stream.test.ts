import { afterAll, describe, expect, test } from 'bun:test'
import { ConfigService } from '../src/config/config.service'
import { RunChunkStore } from '../src/modules/projects/run-chunk.store'
import { RunStreamService } from '../src/modules/projects/run-stream.service'

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const id = () => crypto.randomUUID()

// Run recordings in this process's in-memory log (a RunStream Durable Object on Cloudflare runs
// the same core RunLog).
describe('run recordings', () => {
  const stores: RunChunkStore[] = []
  const makeStore = (env: Record<string, string> = {}) => {
    const store = new RunChunkStore(ConfigService.of(env))
    stores.push(store)
    return store
  }
  const sql = (store: RunChunkStore, q: string, p: unknown[] = []) => store.localEngine!.exec(q, p as never).rows
  const count = (store: RunChunkStore, run: string) => Number(sql(store, 'SELECT count(*) AS n FROM run_chunks WHERE run_id = ?', [run])[0].n)
  const ttl = (store: RunChunkStore, run: string) => (Number(sql(store, 'SELECT expires_at FROM run_expiry WHERE run_id = ?', [run])[0]?.expires_at ?? 0) - Date.now()) / 1000
  const expireIn = (store: RunChunkStore, run: string, ms: number) => sql(store, 'UPDATE run_expiry SET expires_at = ? WHERE run_id = ?', [Date.now() + ms, run])
  afterAll(() => { for (const store of stores) store.close() })

  test('atomic expiry, idempotent retry, sequence validation, and end marker', async () => {
    const store = makeStore()
    const run = id()
    await store.begin(run)
    await store.append(run, 0, '中文')
    await store.append(run, 0, '中文')
    expect(count(store, run)).toBe(2)
    await expect(store.append(run, 0, 'different')).rejects.toThrow('conflicting')
    await expect(store.append(run, 2, 'gap')).rejects.toThrow('sequence gap')
    expireIn(store, run, 10_000)
    await store.touch(run)
    expect(ttl(store, run)).toBeGreaterThan(7100)
    expireIn(store, run, 10_000)
    await store.finish(run, 1)
    expect(ttl(store, run)).toBeGreaterThan(7100)
    await expect(store.append(run, 2, 'late')).rejects.toThrow('already ended')
    const rows = sql(store, 'SELECT n, total FROM run_chunks WHERE run_id = ? ORDER BY n', [run])
    expect(rows.map((r) => Number(r.n))).toEqual([1, 2, 3])
    expect(Number(rows[1].total)).toBe(6) // UTF-8 byte count, not JS string length.
  })

  test('two readers both replay history and receive the complete live tail', async () => {
    const writer = makeStore()
    const run = id()
    await writer.begin(run)
    await writer.append(run, 0, 'history\n')
    const a = await new RunStreamService(writer).replay(run, async () => true)
    const b = await new RunStreamService(writer).replay(run, async () => true)
    const outputs = Promise.all([new Response(a).text(), new Response(b).text()])
    await writer.append(run, 1, 'tail\n')
    await writer.finish(run, 2)
    expect(await outputs).toEqual(['history\ntail\n', 'history\ntail\n'])
  })

  test('flushes during a quiet tool call, then flushes the final partial batch', async () => {
    const store = makeStore()
    const service = new RunStreamService(store)
    const run = id()
    let producer!: ReadableStreamDefaultController<string>
    const capture = service.capture(run, new ReadableStream({ start(c) { producer = c } }))
    producer.enqueue('first')
    await delay(400)
    expect(count(store, run)).toBe(2)
    producer.enqueue('last')
    producer.close()
    await capture
    const replay = await service.replay(run, async () => false)
    expect(await new Response(replay).text()).toBe('firstlast')
  })

  test('heartbeat renews the whole run even with no new chunks', async () => {
    const store = makeStore({ RUN_CHUNKS_TTL_SECONDS: '60' })
    const run = id()
    let producer!: ReadableStreamDefaultController<string>
    const capture = new RunStreamService(store).capture(run, new ReadableStream({ start(c) { producer = c } }))
    await delay(100)
    expireIn(store, run, 15_000)
    await delay(10_300)
    expect(ttl(store, run)).toBeGreaterThan(50)
    producer.close()
    await capture
  }, 15_000)

  test('expired recordings cannot be recreated from a partial tail', async () => {
    const store = makeStore()
    const run = id()
    await store.begin(run)
    expireIn(store, run, 1)
    await delay(20)
    expect(await new RunStreamService(store).replay(run, async () => true)).toBeNull()
    await expect(store.append(run, 0, 'tail')).rejects.toThrow('expired')
    expect(count(store, run)).toBe(0)
  })

  test('a worker failure before stream creation returns its durable error', async () => {
    const service = new RunStreamService(makeStore())
    const stream = await service.replay(
      id(),
      async () => false,
      true,
      async () => 'No model configured',
    )
    expect(await new Response(stream).text()).toContain('No model configured')
  })

  test('size limit discards the recording while fully draining generation', async () => {
    const store = makeStore({ RUN_CHUNKS_MAX_BYTES: '8192' })
    const run = id()
    let generated = 0
    await new RunStreamService(store).capture(run, new ReadableStream({
      pull(c) { if (generated++ < 4) c.enqueue('x'.repeat(9000)); else c.close() },
    }))
    expect(generated).toBe(5)
    expect(await store.available(run)).toBe(false)
  })

  test('missing prefix falls back; a mid-stream gap emits a protocol error', async () => {
    const store = makeStore()
    const service = new RunStreamService(store)
    const run = id()
    await store.begin(run)
    await store.append(run, 0, 'first')
    await store.append(run, 1, 'second')
    await store.finish(run, 2)
    sql(store, 'DELETE FROM run_chunks WHERE run_id = ? AND n = 2', [run])
    expect(await new Response(await service.replay(run, async () => false)).text()).toContain('"type":"error"')
    sql(store, 'DELETE FROM run_chunks WHERE run_id = ? AND n = 1', [run])
    expect(await service.replay(run, async () => false)).toBeNull()
  })

  test('cancel releases a blocked reader and leaves the writer usable', async () => {
    const store = makeStore()
    const run = id()
    await store.begin(run)
    const stream = (await new RunStreamService(store).replay(run, async () => true))!
    const reader = stream.getReader()
    const pending = reader.read()
    await delay(30)
    await reader.cancel()
    expect((await pending).done).toBe(true)
    await store.append(run, 0, 'still generating')
    expect(await store.available(run)).toBe(true)
  })

  test('a dead writer without an end marker requests transcript recovery', async () => {
    const store = makeStore()
    const run = id()
    await store.begin(run)
    const stream = await new RunStreamService(store).replay(run, async () => false)
    expect(await new Response(stream).text()).toContain('"type":"error"')
  })

  test('drains the tail if the run closes between a read timeout and the status check', async () => {
    const store = makeStore()
    const run = id()
    await store.begin(run)
    const stream = await new RunStreamService(store).replay(run, async () => {
      await store.append(run, 0, 'last bytes')
      await store.finish(run, 1)
      return false
    })
    expect(await new Response(stream).text()).toBe('last bytes')
  })
})
