import { Injectable } from '../../di'
import { PassThrough, Readable } from 'node:stream'
import { once } from 'node:events'
import { ZipArchive } from 'archiver'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { json } from '../../database/sql'
import { ProjectDataService } from '../projectdb/project-data.service'
import { LimitsService } from '../limits/limits.service'
import { Forbidden } from '../../common/errors'
import type { ProjectCtx } from '../auth/access.service'
import { readPartedFile, type StoredFile } from '../apps/source-store'

export function exportablePath(path: string) {
  return (
    !!path &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    !path
      .split('/')
      .some(
        (s) =>
          s === '..' ||
          s === '.' ||
          /^(node_modules|dist|build|coverage|\.cache|\.next|\.git|\.pi|\.ssh|\.aws|\.npmrc|\.netrc|credentials(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|service[-_]?account(?:\.[^/]*)?)$/.test(
            s,
          ) ||
          (/^\.env(?:\.|$)/.test(s) && s !== '.env.example') ||
          /\.(pem|key)$/i.test(s),
      )
  )
}
/** Source files read per query while streaming an export. */
const SOURCE_PAGE = 32

@Injectable()
export class ExportsService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly data: ProjectDataService,
    private readonly limits: LimitsService,
  ) {}
  async assert(ctx: ProjectCtx) {
    if (!(await this.limits.plan(ctx.project.workspace_id)).exports) throw new Forbidden('Pro is required for complete exports')
  }
  /** The project's database as SQLite SQL text: `sqlite3 new.db < project.sql` rebuilds it. */
  async sql(ctx: ProjectCtx): Promise<Readable> {
    await this.assert(ctx)
    return Readable.from([await this.data.dump(ctx.project.id)])
  }
  async source(ctx: ProjectCtx): Promise<Readable> {
    await this.assert(ctx)
    const zip = new ZipArchive({ zlib: { level: 6 } }),
      out = new PassThrough()
    zip.on('error', (e) => out.destroy(e))
    zip.pipe(out)
    out.once('close', () => {
      zip.abort()
    })
    void (async () => {
      try {
        // Paged reads, each its own statement: no transaction stays open while the client
        // downloads. A file saved mid-export may appear in its old or new form, as with any copy.
        const apps = await this.pool.query(
          'SELECT a.id FROM lb_apps a JOIN lb_app_files s ON s.app_id=a.id WHERE a.project_id=$1 ORDER BY a.id',
          [ctx.project.id],
        )
        for (const { id } of apps.rows) {
          let after: [string, number] = ['', -1]
          while (!out.destroyed) {
            const page = await this.pool.query(
              `SELECT f.key AS i, f.value->>'path' AS path, f.value AS file FROM lb_app_files s, json_each(s.files) f
              WHERE s.app_id=$1 AND (f.value->>'path', f.key) > ($2, $3) ORDER BY 2, 1 LIMIT ${SOURCE_PAGE}`,
              [id, ...after],
            )
            if (!page.rows.length) break
            const last = page.rows.at(-1)
            after = [last.path, last.i]
            for (const row of page.rows) {
              if (out.destroyed) break
              const file = json<StoredFile>(row.file)
              if (!file || typeof file.path !== 'string' || !exportablePath(file.path)) continue
              if (file.parts) file.content = await readPartedFile(this.pool, id, file.path)
              await this.append(zip, out, `apps/${id}/${file.path}`, Buffer.from(file.content ?? '', file.encoding === 'base64' ? 'base64' : 'utf8'))
            }
          }
        }
        if (!out.destroyed) await zip.finalize()
      } catch (e) {
        out.destroy(e instanceof Error ? e : new Error('Source export failed'))
      }
    })()
    return out
  }

  /** One entry, waiting until the archive has taken it (or the download was abandoned). */
  private async append(zip: ZipArchive, out: PassThrough, name: string, bytes: Buffer) {
    const entered = once(zip, 'entry')
    zip.append(
      Readable.from(
        (function* () {
          for (let i = 0; i < bytes.length; i += 65536) yield bytes.subarray(i, i + 65536)
        })(),
      ),
      { name },
    )
    let cancel!: () => void
    const canceled = new Promise<never>((_, reject) => {
      cancel = () => reject(new Error('Export canceled'))
      out.once('close', cancel)
    })
    try {
      await Promise.race([entered, canceled])
    } finally {
      out.off('close', cancel)
    }
  }
}
