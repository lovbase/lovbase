import 'reflect-metadata'
import { Container } from './di'
import { Logger } from './common/logger'
import { bindingBackend, providePools } from './database/pool.provider'
import { provideAuth } from './modules/auth/auth.provider'
import { createHttp, type Fallback } from './http/app'
import { WEB_PROVIDERS } from './providers'
import { CLOUDFLARE, type CloudflareBindings } from './runtime/cloudflare'
import { WorkerRuntimeService, type JobMessage } from './modules/jobs/worker-runtime.service'
import type { Api } from './bootstrap'
import { setTemplateSource } from './modules/templates/registry'
import type { AppFile } from './modules/apps/apps.service'

// ── Lovbase as a Cloudflare Worker ──
// The web app's Worker (app/src/server.ts) calls this with its `env`. One container per isolate,
// built on first use: the platform database and every project's are Durable Objects bound in
// `env`; jobs arrive as Queue messages; maintenance runs on a Cron Trigger. Configuration comes
// from `process.env`, which the `nodejs_compat_populate_process_env` flag fills from vars and
// secrets.

export type WorkerEnv = CloudflareBindings & Record<string, unknown>
export type WorkerApi = Api & {
  queue(messages: { body: unknown; ack(): void; retry(): void }[]): Promise<void>
  /** The per-minute Cron Trigger. */
  scheduled(scheduledTime: number): Promise<void>
}

let built: Promise<WorkerApi> | null = null

export function workerApi(env: WorkerEnv, fallback?: Fallback): Promise<WorkerApi> {
  built ??= build(env, fallback).catch((err) => { built = null; throw err })
  return built
}

async function build(env: WorkerEnv, fallback?: Fallback): Promise<WorkerApi> {
  if (!env.PlatformDb) throw new Error('PlatformDb binding missing')
  const assets = env.ASSETS
  if (assets) setTemplateSource(async (id) => {
    const r = await assets.fetch(new Request(`https://assets.invalid/_templates/${id}.json`))
    if (!r.ok) throw new Error(`packaged template ${id} missing (${r.status})`)
    return await r.json() as AppFile[]
  })
  const c = new Container()
  c.provide(CLOUDFLARE, () => env)
  providePools(c, bindingBackend(env.PlatformDb))
  provideAuth(c)
  const container = await c.init(WEB_PROVIDERS)
  const http = createHttp(container, fallback)
  const runtime = container.get(WorkerRuntimeService)
  new Logger('api').log('worker api ready')
  return {
    container,
    get: (token) => container.get(token),
    fetch: (req) => Promise.resolve(http.fetch(req)),
    close: () => container.close(),
    express: () => { throw new Error('no Express in a Worker') },
    async queue(messages) {
      // Each message is its own job; they run side by side within the batch.
      // A failed delivery is retried on its own; the job row stays the source of truth either way.
      await Promise.all(messages.map(async (m) => {
        try { await runtime.handle(m.body as JobMessage); m.ack() }
        catch { m.retry() }
      }))
    },
    scheduled: (scheduledTime) => runtime.tick(scheduledTime),
  }
}
