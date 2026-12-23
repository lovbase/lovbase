import { personalWorkspace, type WorkspaceId } from '../workspaces/workspace.types'
import { Injectable } from '../../di'
import { createHash } from 'node:crypto'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { json, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { ConfigService } from '../../config/config.service'
import { StorageService } from './storage.service'
import { LimitsService, SOURCE_FILE_BYTES, type StorageScope } from '../limits/limits.service'
import { parseKey, chatAttachmentKey } from './keys'

/** Idempotent inventory; only a successful complete listing may remove old manifest entries. */
@Injectable()
export class StorageReconciler {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly cfg: ConfigService,
    private readonly storage: StorageService,
    private readonly limits: LimitsService,
  ) {}
  async reconcile() {
    await this.schema.ready()
    const started = new Date(),
      entries = new Map<string, StorageScope & { bytes: number }>()
    const projects = (await this.pool.query('SELECT id,workspace_id FROM lb_projects WHERE workspace_id IS NOT NULL'))
      .rows
    const known = new Set((await this.pool.query('SELECT id FROM lb_workspaces')).rows.map((r) => r.id))
    const owners = new Map<string, WorkspaceId>(projects.map((p) => [p.id, p.workspace_id]))
    // Read the transcript one project at a time, rather than loading every inline file at once.
    for (const p of projects) {
      const chat = json<any[]>(
        (await this.pool.query('SELECT messages FROM lb_chat WHERE project_id=$1', [p.id])).rows[0]?.messages,
        [],
      ) ?? []
      for (const message of chat)
        for (const part of message.parts ?? []) {
          if (part.type !== 'file' || typeof part.url !== 'string' || !part.url.startsWith('data:')) continue
          const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(part.url)
          if (!m) continue
          let bytes: Buffer
          try {
            bytes = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]))
          } catch {
            continue
          }
          const key =
            'inline:' + chatAttachmentKey(p.id, createHash('sha256').update(bytes).digest('hex'), part.filename)
          entries.set(key, { key, workspaceId: p.workspace_id, projectId: p.id, category: 'attachments', bytes: bytes.length })
        }
    }
    if (this.storage.enabled)
      for (const file of await this.storage.listObjects('')) {
        const parsed = parseKey(file.key)
        if (!parsed || parsed.kind === 'template') continue
        const workspaceId = parsed.kind === 'avatar' ? personalWorkspace(parsed.owner) : owners.get(parsed.owner)
        if (!workspaceId || !known.has(workspaceId)) continue
        entries.set(file.key, {
          key: file.key,
          workspaceId,
          projectId: parsed.kind === 'avatar' ? undefined : parsed.owner,
          category: parsed.kind === 'chat' ? 'attachments' : parsed.kind,
          bytes: file.size,
        })
      }
    const apps = (
      await this.pool.query(
        'SELECT a.id,a.project_id,a.slug FROM lb_apps a JOIN lb_projects p ON p.id=a.project_id WHERE p.workspace_id IS NOT NULL',
      )
    ).rows
    for (const app of apps) {
      const source = await this.pool.query(
        `SELECT coalesce(sum(${SOURCE_FILE_BYTES}),0) bytes
        FROM lb_app_files s CROSS JOIN json_each(s.files) f WHERE s.app_id=$1`,
        [app.id],
      )
      const key = 'source:' + app.id
      entries.set(key, {
        key,
        workspaceId: owners.get(app.project_id)!,
        projectId: app.project_id,
        category: 'source',
        bytes: Number(source.rows[0].bytes),
      })
    }
    if (this.cfg.snapshotsConfigured) {
      const objects = await this.storage.listObjects('', {
        bucket: this.cfg.env.SANDBOX_BUCKET,
        endpoint: this.cfg.sandboxEndpoint,
      })
      for (const app of apps)
        for (const category of ['build', 'published'] as const) {
          const prefix = category === 'build' ? `snap/${app.id}/` : app.slug ? `${app.slug}/` : null
          const bytes = prefix ? objects.filter((o) => o.key.startsWith(prefix)).reduce((n, o) => n + o.size, 0) : 0
          const key = `static:${app.id}:${category}`
          entries.set(key, { key, workspaceId: owners.get(app.project_id)!, projectId: app.project_id, category, bytes })
        }
    }
    const groups = new Map<WorkspaceId, (StorageScope & { bytes: number })[]>()
    for (const entry of entries.values()) {
      const group = groups.get(entry.workspaceId) ?? []
      group.push(entry)
      groups.set(entry.workspaceId, group)
    }
    // Include users with now-empty storage so successfully deleted objects release their usage.
    const accounts = await this.pool.query('SELECT DISTINCT workspace_id FROM lb_storage_files')
    for (const workspaceId of [...projects.map((p) => p.workspace_id), ...accounts.rows.map((r) => r.workspace_id)])
      if (!groups.has(workspaceId)) groups.set(workspaceId, [])
    let incomplete = false
    for (const [workspaceId, files] of groups)
      await this.limits.transaction(workspaceId, async (db) => {
        // Storage can contain orphans from deleted accounts/projects. Live ownership is read inside
        // the (serialized) transaction, so a deletion cannot land between it and the writes below.
        const account = await db.query('SELECT id FROM lb_workspaces WHERE id=$1', [workspaceId])
        if (!account.rowCount) return
        const live = await db.query('SELECT id FROM lb_projects WHERE workspace_id=$1', [workspaceId])
        const projectIds = new Set(live.rows.map((row) => row.id))
        const currentFiles = files.filter((file) => !file.projectId || projectIds.has(file.projectId))
        const reservations = await db.query(
          `SELECT 1 FROM lb_storage_reservations WHERE workspace_id=$1 AND expires_at>${NOW} LIMIT 1`,
          [workspaceId],
        )
        if (reservations.rowCount) { incomplete = true; return }
        for (const f of currentFiles)
          await db.query(
            `INSERT INTO lb_storage_files(key,workspace_id,project_id,category,bytes,updated_at) VALUES($1,$2,$3,$4,$5,${NOW})
        ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes,updated_at=${NOW} WHERE lb_storage_files.updated_at<=$6`,
            [f.key, workspaceId, f.projectId ?? null, f.category, f.bytes, started],
          )
        // Inline files live in transcripts, independently of bucket availability. A cleared
        // transcript must release those bytes even on installations without object storage.
        await db.query(
          `DELETE FROM lb_storage_files WHERE workspace_id=$1 AND updated_at<=$2
          AND key LIKE 'inline:%' AND key NOT IN (SELECT value FROM json_each($3))`,
          [workspaceId, started, currentFiles.map((f) => f.key)],
        )
        if (this.storage.enabled)
          await db.query(
            `DELETE FROM lb_storage_files WHERE workspace_id=$1 AND updated_at<=$2
        AND category IN ('attachments','avatar','thumb','reference') AND key NOT IN (SELECT value FROM json_each($3))`,
            [workspaceId, started, currentFiles.map((f) => f.key)],
          )
      }, true)
    if (incomplete) throw new Error('Storage inventory deferred while uploads are active')
    await this.pool.query('UPDATE lb_billing_control SET storage_ready=1 WHERE id=1')
  }
}
