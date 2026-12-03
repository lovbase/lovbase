import { mkdirSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Inject, Injectable, Optional, type OnApplicationShutdown } from '../../di'
import { ConfigService } from '../../config/config.service'
import { SqlError } from '../../common/errors'
import { ProjectDatabase, dispatch, type DbOp, type DbReply } from '@lovbase/core/projectdb'
import { LocalEngine } from '@lovbase/core/projectdb/local'
import { CLOUDFLARE, stubOf, type CloudflareBindings, type ProjectDbStub } from '../../runtime/cloudflare'
import { fromBase64, toBase64 } from '../../runtime/wire'

/** Where a project's database lives. Both speak the same `DbOp` messages. */
interface Backend {
  call(projectId: string, op: DbOp): Promise<DbReply>
  bookmark(projectId: string): Promise<string>
  restore(projectId: string, bookmark: string): Promise<void>
  destroy(projectId: string): Promise<void>
  close(): void
}

const ID = /^[a-z0-9]{1,40}$/
function checkId(projectId: string) {
  if (!ID.test(projectId)) throw new SqlError('bad project id', 400)
}

/** One SQLite file per project. Development, tests and self-hosting. */
class LocalBackend implements Backend {
  private readonly open = new Map<string, { engine: LocalEngine; db: ProjectDatabase }>()
  constructor(private readonly dir: string) { mkdirSync(dir, { recursive: true }) }

  private file(id: string) { return join(this.dir, `${id}.sqlite`) }
  private get(id: string) {
    let o = this.open.get(id)
    if (!o) {
      const engine = new LocalEngine(this.file(id))
      o = { engine, db: new ProjectDatabase(engine) }
      this.open.set(id, o)
    }
    return o
  }
  private shut(id: string) {
    this.open.get(id)?.engine.close()
    this.open.delete(id)
  }

  async call(id: string, op: DbOp) { return dispatch(this.get(id).db, op) }

  /** A copy of the file. Durable Objects keep 30 days of history; this keeps what it is asked to. */
  async bookmark(id: string) {
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    // A consistent snapshot, taken by SQLite itself: safe while other connections write.
    this.get(id).engine.exec(`VACUUM INTO '${`${this.file(id)}.${name}.bookmark`.replace(/'/g, "''")}'`)
    return name
  }
  /** Copied back in place, in one transaction: the app and the worker may both have the file open. */
  async restore(id: string, bookmark: string) {
    if (!/^[\w-]+$/.test(bookmark)) throw new SqlError('bad bookmark', 400)
    const saved = `${this.file(id)}.${bookmark}.bookmark`
    if (!existsSync(saved)) throw new SqlError('That restore point no longer exists', 404)
    this.get(id).engine.replaceWith(saved)
  }
  async destroy(id: string) {
    this.shut(id)
    for (const suffix of ['', '-wal', '-shm']) rmSync(this.file(id) + suffix, { force: true })
    for (const f of readdirSync(this.dir)) if (f.startsWith(`${id}.sqlite.`) && f.endsWith('.bookmark')) rmSync(join(this.dir, f), { force: true })
  }
  close() { for (const id of this.open.keys()) this.shut(id) }
}

/** A Durable Object per project, behind the sandbox Worker's `/db/:projectId`. */
class CloudflareBackend implements Backend {
  constructor(private readonly url: string, private readonly token: string) {}

  private async post<T>(id: string, body: unknown): Promise<T> {
    const r = await fetch(`${this.url.replace(/\/+$/, '')}/db/${id}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body, toBase64),
    })
    const out = await r.text().then((t) => JSON.parse(t, fromBase64)).catch(() => ({ error: `project database unavailable (${r.status})` })) as { error?: string; status?: number }
    if (!r.ok || out.error) {
      const status = out.status ?? r.status
      // Its own failures are ours, not the caller's: they surface as 503, not as a bad request.
      throw new SqlError(out.error ?? 'project database error', status >= 500 ? 503 : status)
    }
    return out as T
  }
  call(id: string, op: DbOp) { return this.post<DbReply>(id, op) }
  async bookmark(id: string) { return (await this.post<{ result: string }>(id, { op: 'bookmark' })).result }
  async restore(id: string, bookmark: string) { await this.post(id, { op: 'restore', bookmark }) }
  async destroy(id: string) { await this.post(id, { op: 'destroy' }) }
  close() {}
}

/** The same objects bound directly, when the API itself runs in a Worker. */
class BindingBackend implements Backend {
  constructor(private readonly ns: NonNullable<CloudflareBindings['ProjectDb']>) {}
  private stub(id: string): ProjectDbStub { return stubOf(this.ns, id) }

  async call(id: string, op: DbOp) {
    const reply = await this.stub(id).call(op) as DbReply | { error: string; status: number }
    if ('error' in reply) throw new SqlError(reply.error, reply.status >= 500 ? 503 : reply.status)
    return reply
  }
  bookmark(id: string) { return this.stub(id).bookmark() }
  // The object aborts itself to apply the bookmark, which the call reports as an error.
  async restore(id: string, bookmark: string) { await this.stub(id).restore(bookmark).catch(() => {}) }
  destroy(id: string) { return this.stub(id).destroy() }
  close() {}
}

/**
 * Transport to each project's own database. Knows nothing about plans, quotas or read-only
 * projects — `ProjectDataService` applies those before anything reaches here.
 */
@Injectable()
export class ProjectDbService implements OnApplicationShutdown {
  private readonly backend: Backend

  constructor(cfg: ConfigService, @Optional() @Inject(CLOUDFLARE) cf?: CloudflareBindings) {
    this.backend = cf?.ProjectDb ? new BindingBackend(cf.ProjectDb)
      : cfg.data === 'cloudflare'
      ? new CloudflareBackend(cfg.sandboxUrl, cfg.env.SANDBOX_INTERNAL_TOKEN)
      : new LocalBackend(resolve(cfg.env.DATA_DIR, 'projects'))
  }

  async call<T = unknown>(projectId: string, op: DbOp): Promise<DbReply<T>> {
    checkId(projectId)
    try { return (await this.backend.call(projectId, op)) as DbReply<T> }
    catch (err) {
      // The local engine throws core errors; the API's error handler maps its own `DomainError`s.
      const e = err as { message?: string; status?: unknown }
      if (err instanceof SqlError || typeof e.status !== 'number') throw err
      throw new SqlError(String(e.message), e.status)
    }
  }
  bookmark(projectId: string) { checkId(projectId); return this.backend.bookmark(projectId) }
  restore(projectId: string, bookmark: string) { checkId(projectId); return this.backend.restore(projectId, bookmark) }
  destroy(projectId: string) { checkId(projectId); return this.backend.destroy(projectId) }

  onApplicationShutdown() { this.backend.close() }
}
