import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Container, Inject, Injectable, type OnApplicationShutdown } from '../di'
import { ConfigService } from '../config/config.service'
import { createPool, PlatformSqlError, type PlatformBackend, type Pool } from '@lovbase/core/platformdb'
import { localPool } from '@lovbase/core/platformdb/local'
import { fromBase64, toBase64 } from '../runtime/wire'

// ── Lovbase's own database ──
// One SQLite database for the platform's tables (accounts, projects, billing, sessions…), behind a
// `pg.Pool`-shaped facade (see core/src/platformdb): a file under DATA_DIR locally, the PlatformDb
// Durable Object on Cloudflare — bound directly when the API runs in a Worker, over HTTP otherwise.

export type { Pool, PoolClient, Queryable, QueryResult } from '@lovbase/core/platformdb'

export const PLATFORM_POOL = Symbol('PLATFORM_POOL')
/** @deprecated The old name, from when this was Postgres. */
export const PG_POOL = PLATFORM_POOL

export const InjectPool = () => Inject(PLATFORM_POOL)

type Failure = { error: string; code?: string }
const failed = (r: unknown): r is Failure => !!r && typeof r === 'object' && 'error' in r
const unwrap = <T>(r: T | Failure): T => {
  if (failed(r)) throw new PlatformSqlError(r.error, r.code)
  return r
}

type Migrate = (version: string, statements: readonly string[]) => Promise<unknown>

/** The PlatformDb object as a backend, given something that speaks its calls. */
export function durableBackend(call: (op: 'begin' | 'exec' | 'commit' | 'rollback', session: string | null, sql?: string, params?: readonly unknown[]) => Promise<unknown>, migrate: Migrate): PlatformBackend {
  return {
    begin: async (s) => { unwrap(await call('begin', s)) },
    exec: async (s, sql, params) => unwrap(await call('exec', s, sql, params)) as never,
    commit: async (s) => { unwrap(await call('commit', s)) },
    rollback: async (s) => { unwrap(await call('rollback', s)) },
    migrate: async (version, statements) => { unwrap(await migrate(version, statements)) },
  }
}

/** The object behind the sandbox Worker's `/platform`, for an API running outside Workers. */
export function httpBackend(url: string, token: string): PlatformBackend {
  const send = async (body: Record<string, unknown>) => {
    const r = await fetch(`${url.replace(/\/+$/, '')}/platform`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body, toBase64),
    })
    if (r.status >= 500 || r.status === 401) throw new PlatformSqlError(`platform database unavailable (${r.status})`)
    return JSON.parse(await r.text(), fromBase64)
  }
  return durableBackend(
    (op, session, sql, params) => send({ op, session, sql, params }),
    (version, statements) => send({ op: 'migrate', version, statements }))
}

/** The PlatformDb Durable Object namespace, when the API itself runs in a Worker. */
export type PlatformNamespace = {
  idFromName(name: string): unknown
  get(id: unknown, opts?: { locationHint?: string }): {
    begin(s: string): Promise<unknown>
    exec(s: string | null, sql: string, params: readonly unknown[]): Promise<unknown>
    commit(s: string): Promise<unknown>
    rollback(s: string): Promise<unknown>
    migrate(version: string, statements: readonly string[]): Promise<unknown>
  }
}
export function bindingBackend(ns: PlatformNamespace): PlatformBackend {
  const stub = () => ns.get(ns.idFromName('platform'), { locationHint: 'wnam' })
  return durableBackend((op, s, sql, params) =>
    op === 'exec' ? stub().exec(s, sql ?? '', params ?? []) : stub()[op](s!),
    (version, statements) => stub().migrate(version, statements))
}

/** Registers the pool. A Worker passes its own backend (the binding); otherwise DATA decides. */
export function providePools(c: Container, backend?: PlatformBackend) {
  c.provide(PLATFORM_POOL, (di) => {
    if (backend) return createPool(backend)
    const cfg = di.get(ConfigService)
    if (cfg.data === 'cloudflare') return createPool(httpBackend(cfg.sandboxUrl, cfg.env.SANDBOX_INTERNAL_TOKEN))
    const file = resolve(cfg.env.DATA_DIR, 'platform.sqlite')
    mkdirSync(dirname(file), { recursive: true })
    return localPool(file)
  })
}

/** Closes the pool on shutdown so a redeploy does not leave a file handle behind. */
@Injectable()
export class PoolCloser implements OnApplicationShutdown {
  constructor(@InjectPool() private readonly pool: Pool) {}
  async onApplicationShutdown() {
    await this.pool.end().catch(() => {})
  }
}
