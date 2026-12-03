import { Inject, Injectable, Optional } from '../../di'
import { ConfigService } from '../../config/config.service'
import { RunLog, type RunChunk } from '@lovbase/core/runtime'
import { LocalEngine } from '@lovbase/core/projectdb/local'
import { CLOUDFLARE, stubOf, type CloudflareBindings, type RunStreamStub } from '../../runtime/cloudflare'

export type { RunChunk } from '@lovbase/core/runtime'

// ── Live run recordings ──
// Every chunk an agent turn streams is recorded so a reconnecting browser can replay the run and
// follow it (core/src/runtime/runlog.ts has the rules). On Cloudflare each run is its own
// RunStream Durable Object; locally (one process) the recordings live in memory.

type Backend = {
  write(runId: string, n: number, kind: string, chunk: string): Promise<void>
  touch(runId: string): Promise<boolean>
  discard(runId: string): Promise<void>
  available(runId: string): Promise<boolean>
  read(runId: string, cursor: string): Promise<RunChunk[]>
}

const POLL_MS = 150
const BLOCK_MS = 1000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

@Injectable()
export class RunChunkStore {
  private readonly backend: Backend
  private closed = false
  /** Locally, the in-memory database holding the recordings (tests look inside it). */
  readonly localEngine?: LocalEngine

  constructor(cfg: ConfigService, @Optional() @Inject(CLOUDFLARE) cf?: CloudflareBindings) {
    const ttlMs = cfg.env.RUN_CHUNKS_TTL_SECONDS * 1000, maxBytes = cfg.env.RUN_CHUNKS_MAX_BYTES
    if (cf?.RunStream) {
      const ns = cf.RunStream
      const stub = (runId: string): RunStreamStub => stubOf(ns, runId)
      this.backend = {
        write: async (runId, n, kind, chunk) => {
          const r = await stub(runId).write(runId, n, kind, chunk, ttlMs, maxBytes)
          if (r && 'error' in r) throw new Error(r.error)
        },
        touch: (runId) => stub(runId).touch(runId, ttlMs),
        discard: (runId) => stub(runId).discard(runId),
        available: (runId) => stub(runId).available(runId),
        read: (runId, cursor) => stub(runId).read(runId, cursor, 64),
      }
    } else {
      this.localEngine = new LocalEngine(':memory:')
      const log = new RunLog(this.localEngine)
      this.backend = {
        write: async (runId, n, kind, chunk) => log.write(runId, n, kind, chunk, { ttlMs, maxBytes }),
        touch: async (runId) => log.touch(runId, ttlMs),
        discard: async (runId) => { log.discard(runId) },
        available: async (runId) => log.available(runId),
        read: async (runId, cursor) => log.read(runId, cursor, 64),
      }
      // Expired recordings are dropped even if nobody reads them again.
      const sweep = setInterval(() => log.sweep(), 60_000)
      ;(sweep as { unref?: () => void }).unref?.()
    }
  }

  private async write(runId: string, n: number, kind: string, chunk = '') {
    if (this.closed) throw new Error('run recording store closed')
    await this.backend.write(runId, n, kind, chunk)
  }

  begin(runId: string) { return this.write(runId, 1, 'start') }
  append(runId: string, seq: number, chunk: string) { return this.write(runId, seq + 2, 'chunk', chunk) }
  finish(runId: string, count: number) { return this.write(runId, count + 2, 'end') }

  async touch(runId: string) {
    if (!await this.backend.touch(runId)) throw new Error('run recording expired')
  }

  async discard(runId: string) {
    try { await this.backend.discard(runId) } catch { /* expiry removes it anyway */ }
  }

  async available(runId: string): Promise<boolean> {
    try { return await this.backend.available(runId) } catch { return false }
  }

  /** A cursor over one run. A blocking read waits up to a second for something new. */
  async reader(runId: string) {
    if (this.closed) throw new Error('run recording store closed')
    let open = true
    return {
      read: async (cursor: string, block = true): Promise<RunChunk[]> => {
        const deadline = Date.now() + (block ? BLOCK_MS : 0)
        for (;;) {
          const got = await this.backend.read(runId, cursor)
          if (got.length || !open || this.closed || Date.now() >= deadline) return got
          await sleep(POLL_MS)
        }
      },
      close: () => { open = false },
    }
  }

  /** Called after TurnService has drained in-flight recordings. */
  close() { this.closed = true }
}
