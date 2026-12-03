import { DurableObject } from 'cloudflare:workers'
import { RunLog, type RunChunk } from '@lovbase/core/runtime'
import { DurableEngine } from './durable-engine'

// ── Run recordings and events ──
// RunStream: one object per agent run, recording its streamed chunks so a reconnecting browser can
// replay and follow it; an alarm drops the recording when it expires.
// EventsHub: one object that fans "something changed, reload" hints out to every open event
// stream, over hibernatable WebSockets (an idle subscriber costs nothing).

type Failure = { error: string }
const attempt = <T>(fn: () => T): T | Failure => {
  try { return fn() } catch (err) { return { error: err instanceof Error ? err.message : String(err) } }
}

export class RunStream extends DurableObject {
  private log: RunLog

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never)
    this.log = new RunLog(new DurableEngine(ctx.storage))
  }

  private async schedule() {
    const next = this.log.sweep()
    if (next === null) await this.ctx.storage.deleteAlarm()
    else await this.ctx.storage.setAlarm(next)
  }

  async write(runId: string, n: number, kind: string, chunk: string, ttlMs: number, maxBytes: number) {
    const r = attempt(() => this.log.write(runId, n, kind, chunk, { ttlMs, maxBytes }))
    await this.schedule()
    return r ?? null
  }
  async touch(runId: string, ttlMs: number) {
    const ok = this.log.touch(runId, ttlMs)
    await this.schedule()
    return ok
  }
  async discard(runId: string) {
    this.log.discard(runId)
    await this.clear()
  }
  /** Nothing left: drop the object's storage, and start a fresh (empty) log in case it is reused. */
  private async clear() {
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.log = new RunLog(new DurableEngine(this.ctx.storage))
  }
  available(runId: string) { return this.log.available(runId) }
  read(runId: string, cursor: string, count?: number): RunChunk[] { return this.log.read(runId, cursor, count) }

  async alarm() {
    if (this.log.sweep() === null) await this.clear()
    else await this.schedule()
  }
}

export class EventsHub extends DurableObject {
  /** A subscriber connects with `?topics=a,b`; each topic is a tag on its socket. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 })
    const topics = (new URL(request.url).searchParams.get('topics') ?? '').split(',').filter(Boolean).slice(0, 10)
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1], topics)
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  publish(topic: string, type: string, payload: unknown) {
    const message = JSON.stringify({ topic, type, payload })
    for (const ws of this.ctx.getWebSockets(topic)) {
      try { ws.send(message) } catch { /* closing; it will be dropped */ }
    }
  }

  webSocketMessage() { /* subscribers only listen */ }
  webSocketClose(ws: WebSocket, code: number) { try { ws.close(code) } catch { /* already closed */ } }
}
