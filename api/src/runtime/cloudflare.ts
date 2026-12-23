// ── Cloudflare bindings, when the API runs in a Worker ──
// The Worker entry (worker-entry.ts) puts its `env` here. Services that have a Cloudflare form
// (run recordings, events, the job queue, project and platform databases) use these bindings when
// present and their local, single-process form otherwise. The Durable Object classes live in the
// sandbox Worker; the API Worker binds them by `script_name`. Shapes are structural on purpose:
// this package does not depend on @cloudflare/workers-types.

import type { RunChunk } from '@lovbase/core/runtime'
import type { DbOp } from '@lovbase/core/projectdb'
import type { PlatformNamespace } from '../database/pool.provider'

export const CLOUDFLARE = Symbol('CLOUDFLARE')

type Namespace<T> = { idFromName(name: string): unknown; get(id: unknown, opts?: { locationHint?: string }): T }

export type RunStreamStub = {
  write(runId: string, n: number, kind: string, chunk: string, ttlMs: number, maxBytes: number): Promise<{ error: string } | null>
  touch(runId: string, ttlMs: number): Promise<boolean>
  discard(runId: string): Promise<void>
  available(runId: string): Promise<boolean>
  read(runId: string, cursor: string, count?: number): Promise<RunChunk[]>
}
export type EventsHubStub = {
  publish(topic: string, type: string, payload: unknown): Promise<void>
  fetch(request: Request): Promise<Response>
}
export type ProjectDbStub = {
  call(op: DbOp): Promise<unknown>
  bookmark(): Promise<string>
  restore(bookmark: string): Promise<void>
  destroy(): Promise<void>
}
export type JobQueue = { send(body: unknown, opts?: { delaySeconds?: number }): Promise<void> }

/** Cloudflare Workflows, as far as starting a run goes. Creating an id that exists throws. */
export type JobWorkflow = { create(opts: { id: string; params: { jobId: string } }): Promise<unknown> }

export type CloudflareBindings = {
  PlatformDb?: PlatformNamespace
  ProjectDb?: Namespace<ProjectDbStub>
  RunStream?: Namespace<RunStreamStub>
  EventsHub?: Namespace<EventsHubStub>
  /** The web app's static files (packaged templates live there too). */
  ASSETS?: { fetch(request: Request): Promise<Response> }
  /** Runs each job in an instance of its own, named after the job (app/src/worker.ts). */
  JOB_RUNS?: JobWorkflow
  /** Delayed reminders to look at the scheduled tasks: `{ task: 'due' }`. */
  JOBS?: JobQueue
}

/** Objects are placed near the sandbox containers (and `placement` in app/wrangler.jsonc keeps the Worker close). */
export const PLACEMENT = 'wnam'
export const stubOf = <T>(ns: Namespace<T>, name: string): T => ns.get(ns.idFromName(name), { locationHint: PLACEMENT })
