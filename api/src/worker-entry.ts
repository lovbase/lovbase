import 'reflect-metadata'
import { Container } from './di'
import { Logger } from './common/logger'
import { bindingBackend, providePools } from './database/pool.provider'
import { SchemaService } from './database/schema.service'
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
// `env`; each job runs in a Workflow instance; maintenance runs on a Cron Trigger. Configuration comes
// from `process.env`, which the `nodejs_compat_populate_process_env` flag fills from vars and
// secrets.

export type WorkerEnv = CloudflareBindings & Record<string, unknown>
export type WorkerApi = Api & {
  /** One job, start to end: the body of a Workflow instance (app/src/worker.ts). */
  runJob(jobId: string): Promise<void>
  queue(messages: { body: unknown; ack(): void; retry(): void }[]): Promise<void>
  /** The per-minute Cron Trigger. */
  scheduled(scheduledTime: number): Promise<void>
}

let built: WorkerApi | null = null

/**
 * Built once per isolate and shared by its requests, so building must stay synchronous: a promise
 * started by one request dies with it, and every later request of the isolate would wait on it
 * for ever. What needs the network (the schema) is awaited by each request for itself, below.
 */
export function workerApi(env: WorkerEnv, fallback?: Fallback): WorkerApi {
  return built ??= build(env, fallback)
}

function build(env: WorkerEnv, fallback?: Fallback): WorkerApi {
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
  // `create`, not `init`: the hooks do I/O, and the timers they start belong to a server process.
  const container = c.create(WEB_PROVIDERS)
  const http = createHttp(container, fallback)
  const runtime = container.get(WorkerRuntimeService)
  const schema = container.get(SchemaService)
  new Logger('api').log('worker api ready')
  return {
    container,
    get: (token) => container.get(token),
    async fetch(req) {
      await schema.onModuleInit()
      return http.fetch(req)
    },
    close: () => container.close(),
    express: () => { throw new Error('no Express in a Worker') },
    async runJob(jobId) {
      await schema.onModuleInit()
      await runtime.runJob(jobId)
    },
    async queue(messages) {
      await schema.onModuleInit()
      // A failed delivery is retried on its own; the database stays the source of truth either way.
      await Promise.all(messages.map(async (m) => {
        try { await runtime.handle(m.body as JobMessage); m.ack() }
        catch { m.retry() }
      }))
    },
    async scheduled(scheduledTime) {
      await schema.onModuleInit()
      await runtime.tick(scheduledTime)
    },
  }
}
