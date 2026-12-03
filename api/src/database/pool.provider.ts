import { Container, Inject, Injectable, type OnApplicationShutdown } from '../di'
import { Logger } from '../common/logger'
import pg from 'pg'
import { ConfigService } from '../config/config.service'

// ── The process-wide pool ──
// Postgres holds only Lovbase's own tables (projects' data lives in their own SQLite databases),
// and the API is one long-lived Node process, so a single shared pool is the whole story.

export const PG_POOL = Symbol('PG_POOL')

export const InjectPool = () => Inject(PG_POOL)

function make(name: string, connectionString: string, max: number) {
  const pool = new pg.Pool({ connectionString, max })
  pool.on('error', (err) => new Logger('pg').error(`${name} pool: ${err.message}`))
  return pool
}

/** Registers the pool on a container. */
export function providePools(c: Container) {
  c.provide(PG_POOL, (di) => { const cfg = di.get(ConfigService); return make('owner', cfg.env.DATABASE_URL, cfg.env.PG_POOL_MAX) })
}

/** Closes the pool on shutdown so a redeploy does not leave connections behind. */
@Injectable()
export class PoolCloser implements OnApplicationShutdown {
  constructor(@InjectPool() private readonly pool: pg.Pool) {}
  async onApplicationShutdown() {
    await this.pool.end().catch(() => {})
  }
}
