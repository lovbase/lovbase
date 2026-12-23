import { LimitsService } from '../limits/limits.service'
import { Injectable } from '../../di'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { randomId } from '../../common/ids'
import { NotFound, SlugTaken } from '../../common/errors'
import { readSource, writeSource } from './source-store'
import { FILES_PREFIX } from '../storage/attachments.service'
import { thumbKey } from '../storage/keys'

/** A frontend built on a workspace. One workspace can have several, all sharing the same data. */
export type App = { id: string; project_id: string; name: string; created_at: string; slug: string | null; published_at: string | null; snap_at: string | null; source_version: number; snapshot_version: number; runtime_state: 'live' | 'snapshot' | 'cold' | 'snapshot_failed' }
export type AppFile = { path: string; content: string; encoding?: 'base64' }

/** What a project's first app is called until something knows better. */
export const DEFAULT_APP_NAME = 'Main app'

/** What a stored source tree weighs, for one saved before its size was recorded. */
const sourceBytes = (items: AppFile[]) =>
  items.reduce((n, f) => n + Buffer.byteLength(f.content ?? '', f.encoding === 'base64' ? 'base64' : 'utf8'), 0)

const canonicalSource = (items: AppFile[]) => JSON.stringify(items.map(f => [f.path, f.content, f.encoding ?? 'utf8']).toSorted((a,b) => a[0].localeCompare(b[0])))

@Injectable()
export class AppsService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService, private readonly limits: LimitsService) {}

  async list(projectId: string): Promise<App[]> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_apps WHERE project_id = $1 ORDER BY created_at, rowid`, [projectId])
    return r.rows as App[]
  }

  async find(projectId: string, appId: string): Promise<App | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_apps WHERE id = $1 AND project_id = $2`, [appId, projectId])
    return (r.rows[0] as App) ?? null
  }

  /** An app without knowing its project — the caller then derives the project to check against. */
  async findById(appId: string): Promise<App | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_apps WHERE id = $1`, [appId])
    return (r.rows[0] as App) ?? null
  }

  async get(projectId: string, appId: string): Promise<App> {
    const a = await this.find(projectId, appId)
    if (!a) throw new NotFound('App not found')
    return a
  }

  async create(projectId: string, name: string): Promise<App> {
    const r = await this.pool.query(
      `INSERT INTO lb_apps (id, project_id, name) VALUES ($1, $2, $3) RETURNING *`, ['b' + randomId(11), projectId, name])
    return r.rows[0] as App
  }

  async rename(projectId: string, appId: string, name: string) {
    await this.pool.query(`UPDATE lb_apps SET name = $3, updated_at = ${NOW} WHERE id = $1 AND project_id = $2`,
      [appId, projectId, name])
  }

  async remove(projectId: string, appId: string) {
    const workspaceId = await this.limits.owner(projectId)
    await this.limits.transaction(workspaceId, async db => {
      const app = await db.query('SELECT id FROM lb_apps WHERE id=$1 AND project_id=$2',[appId,projectId])
      if (!app.rowCount) throw new NotFound('App not found')
      await db.query('DELETE FROM lb_app_files WHERE app_id=$1',[appId])
      await db.query('DELETE FROM lb_apps WHERE id=$1 AND project_id=$2',[appId,projectId])
      await db.query('DELETE FROM lb_storage_files WHERE key=$1',['source:'+appId])
    })
  }

  // ── Generated source, mirrored out of the sandbox ──
  // A container loses its filesystem when it is evicted, so the source is snapshotted here after
  // every change and written back when a fresh container comes up.

  private async getByIdForQuota(appId: string) {
    const app = await this.findById(appId)
    if (!app) throw new NotFound('App not found')
    return app
  }

  /** `elsewhere`: the change was not made in the app's container, whose files are now out of date. */
  async saveSnapshot(appId: string, files: AppFile[], { elsewhere = false } = {}) {
    if (files.length === 0) return
    // Read before the transaction: a `pool.query` inside one would wait for that very transaction.
    const app = await this.getByIdForQuota(appId)
    const bytes = files.reduce((n,f) => n + Buffer.byteLength(f.content, f.encoding === 'base64' ? 'base64' : 'utf8'),0)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const workspaceId = await this.limits.owner(app.project_id,client)
      const saved = await client.query('SELECT files FROM lb_app_files WHERE app_id=$1', [appId])
      const previousFiles = saved.rows[0] ? (await readSource(client, appId, saved.rows[0].files)) ?? [] : null
      if (previousFiles && canonicalSource(previousFiles) === canonicalSource(files)) {
        await client.query('COMMIT')
        return
      }
      const recorded = await client.query(`SELECT bytes FROM lb_storage_files WHERE key='source:'||$1`, [appId])
      const previousBytes = recorded.rows[0] ? Number(recorded.rows[0].bytes) : sourceBytes(previousFiles ?? [])
      const delta = bytes - previousBytes
      if (delta > 0) await this.limits.assertAccount(workspaceId,client,delta)
      await client.query(`INSERT INTO lb_storage_files(key,workspace_id,project_id,category,bytes) VALUES($1,$2,$3,'source',$4)
        ON CONFLICT(key) DO UPDATE SET bytes=EXCLUDED.bytes,updated_at=${NOW}`,['source:' + appId,workspaceId,app.project_id,bytes])
      await writeSource(client, appId, files)
      await client.query(`UPDATE lb_apps SET source_version = source_version + 1, runtime_state = 'live', updated_at = ${NOW}${elsewhere ? ', container_stale = 1' : ''} WHERE id = $1`, [appId])
      if (delta > 0) await this.limits.assertAccount(workspaceId,client)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  async versionedSnapshot(appId: string): Promise<{ files: AppFile[] | null; version: number }> {
    const r = await this.pool.query(`SELECT a.source_version,f.files FROM lb_apps a
      LEFT JOIN lb_app_files f ON f.app_id=a.id WHERE a.id=$1`, [appId])
    if (!r.rowCount) throw new NotFound('App not found')
    return { files: await readSource(this.pool, appId, r.rows[0].files), version: Number(r.rows[0].source_version) }
  }

  async loadSnapshot(appId: string): Promise<AppFile[] | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT files FROM lb_app_files WHERE app_id = $1`, [appId])
    return readSource(this.pool, appId, r.rows[0]?.files)
  }

  /** Whether a container that still has files has older ones than are saved here. */
  async containerStale(appId: string): Promise<boolean> {
    return !!(await this.pool.query('SELECT 1 FROM lb_apps WHERE id = $1 AND container_stale = 1', [appId])).rowCount
  }

  async containerRestored(appId: string) {
    await this.pool.query('UPDATE lb_apps SET container_stale = 0 WHERE id = $1 AND container_stale = 1', [appId])
  }

  /**
   * Whether anything was ever generated for this app. The question the project page asks on
   * every open, for every app — and `loadSnapshot` answered it by shipping the whole source tree
   * out of the database to count it.
   */
  async hasSnapshot(appId: string): Promise<boolean> {
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT 1 FROM lb_app_files WHERE app_id = $1 AND json_array_length(files) > 0`, [appId])
    return r.rowCount! > 0
  }

  // ── Publishing ──

  /**
   * The published subdomain. It defaults to the app id, which is already unique, because names
   * collide constantly ("crm", "todo") and a failed claim at publish time is a bad moment to
   * discover that. A chosen name is a paid feature and goes through `setSlug`.
   */
  async claimSlug(appId: string): Promise<string> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT slug FROM lb_apps WHERE id = $1`, [appId])
    if (r.rows[0]?.slug) return r.rows[0].slug as string
    await this.pool.query(`UPDATE lb_apps SET slug = $1 WHERE id = $1`, [appId])
    return appId
  }

  /** Move an app to a chosen subdomain. Rejects anything already claimed. */
  async setSlug(appId: string, slug: string): Promise<string> {
    await this.schema.ready()
    const taken = await this.pool.query(`SELECT 1 FROM lb_apps WHERE slug = $1 AND id <> $2`, [slug, appId])
    if (taken.rowCount) throw new SlugTaken()
    await this.pool.query(`UPDATE lb_apps SET slug = $2 WHERE id = $1`, [appId, slug])
    return slug
  }

  async clearPublish(appId: string) {
    await this.pool.query(`UPDATE lb_apps SET slug = NULL, published_at = NULL WHERE id = $1`, [appId])
  }

  async markPublished(appId: string) {
    await this.pool.query(`UPDATE lb_apps SET published_at = ${NOW} WHERE id = $1`, [appId])
  }

  /**
   * A cover was taken. Recorded rather than inferred from `published_at`: an app published before
   * covers existed has no picture, and a card that assumes otherwise asks for one and gets a 404.
   * The timestamp doubles as the version in the URL, so a replaced cover is not served from cache.
   */
  async markCovered(appId: string) {
    const app = await this.pool.query(`UPDATE lb_apps SET cover_at = ${NOW} WHERE id = $1 RETURNING project_id`, [appId])
    // The cover is taken after publishing, so a template published straight away captured none.
    // Give it this one rather than leaving its card blank; one that already has a cover keeps it.
    if (app.rows[0])
      await this.pool.query(
        `UPDATE lb_community_templates SET cover_url = $2 WHERE app_id = $1 AND cover_url IS NULL`,
        [appId, FILES_PREFIX + thumbKey(app.rows[0].project_id, appId)],
      )
  }

  /**
   * A built copy was stored. Recorded rather than probed: the preview pane decides what to open
   * before it has asked object storage anything, and one HEAD per app per project load to find
   * out is a round trip for a question the write already answered.
   */
  async versions(appId: string): Promise<{ sourceVersion: number; snapshotVersion: number }> {
    const r = await this.pool.query(`SELECT source_version, snapshot_version FROM lb_apps WHERE id = $1`, [appId])
    return { sourceVersion: Number(r.rows[0]?.source_version ?? 0), snapshotVersion: Number(r.rows[0]?.snapshot_version ?? 0) }
  }

  async markSnapshotted(appId: string, sourceVersion: number) {
    await this.pool.query(
      `UPDATE lb_apps SET snap_at = ${NOW}, snapshot_version = max(snapshot_version, $2),
         runtime_state = 'snapshot', updated_at = ${NOW} WHERE id = $1`, [appId, sourceVersion])
  }

  async markRuntime(appId: string, state: App['runtime_state']) {
    await this.pool.query(`UPDATE lb_apps SET runtime_state = $2, updated_at = ${NOW} WHERE id = $1`, [appId, state])
  }
}
