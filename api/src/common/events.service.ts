import { Inject, Injectable, Optional, type OnApplicationShutdown } from '../di'
import { Logger } from './logger'
import { CLOUDFLARE, stubOf, type CloudflareBindings } from '../runtime/cloudflare'

export type LovbaseEvent = {
  topic: string
  type: string
  payload: unknown
}

type Listener = (event: LovbaseEvent) => void

/**
 * Small event bus for browser state updates. The database stays authoritative: an event only
 * tells connected readers to fetch a fresh snapshot, so delivery is best effort.
 *
 * Locally (one process) it is an in-memory fan-out. On Cloudflare, publishes go to the EventsHub
 * Durable Object and each subscription holds a WebSocket to it, because the request that publishes
 * and the event stream that should hear it usually run in different isolates.
 */
@Injectable()
export class EventsService implements OnApplicationShutdown {
  private readonly log = new Logger('events')
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly sockets = new Set<WebSocket>()
  private closed = false

  constructor(@Optional() @Inject(CLOUDFLARE) private readonly cf?: CloudflareBindings) {}

  private get hub() { return this.cf?.EventsHub && stubOf(this.cf.EventsHub, 'events') }

  async publish(topic: string, type: string, payload: unknown = {}) {
    // The payload is a hint; clients reload the durable snapshot anyway. Keep it small.
    if (JSON.stringify(payload).length > 7_500) payload = {}
    const hub = this.hub
    if (!hub) return this.deliver({ topic, type, payload })
    try { await hub.publish(topic, type, payload) } catch (error) {
      this.log.warn(`event publish failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private deliver(event: LovbaseEvent) {
    for (const listener of this.listeners.get(event.topic) ?? []) {
      try { listener(event) } catch { /* a listener's failure is its own */ }
    }
  }

  subscribe(topics: string[], listener: Listener): () => void {
    if (this.closed) return () => {}
    const hub = this.hub
    if (!hub) {
      for (const topic of topics) {
        let set = this.listeners.get(topic)
        if (!set) this.listeners.set(topic, set = new Set())
        set.add(listener)
      }
      return () => {
        for (const topic of topics) {
          const set = this.listeners.get(topic)
          set?.delete(listener)
          if (set?.size === 0) this.listeners.delete(topic)
        }
      }
    }
    let socket: WebSocket | null = null, stopped = false
    const url = `https://events/subscribe?topics=${encodeURIComponent(topics.join(','))}`
    void hub.fetch(new Request(url, { headers: { upgrade: 'websocket' } })).then((res) => {
      const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket
      if (!ws) throw new Error(`events hub refused the subscription (${res.status})`)
      ;(ws as WebSocket & { accept(): void }).accept()
      if (stopped) { ws.close(1000); return }
      socket = ws
      this.sockets.add(ws)
      ws.addEventListener('message', (m) => {
        try {
          const event = JSON.parse(String(m.data)) as LovbaseEvent
          if (event?.topic && event.type) listener(event)
        } catch { /* ignore a malformed hint */ }
      })
      ws.addEventListener('close', () => this.sockets.delete(ws))
    }).catch((error) => this.log.warn(`event subscribe failed: ${error instanceof Error ? error.message : String(error)}`))
    return () => {
      stopped = true
      if (socket) { this.sockets.delete(socket); try { socket.close(1000) } catch { /* closed */ } }
    }
  }

  async onApplicationShutdown() {
    this.closed = true
    for (const ws of this.sockets) { try { ws.close(1001) } catch { /* closed */ } }
    this.sockets.clear()
    this.listeners.clear()
  }
}
