import { inMemberWorkspace } from '../workspaces/workspaces.service'
import { Injectable } from '../../di'
import { feedbackInput, feedbackStatus, FEEDBACK_IMAGE_BYTES, type FeedbackInput, type FeedbackStatus } from '@lovbase/core/feedback'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { bool, json, nowPlus, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { DomainError, Forbidden, NotFound, TooManyRequests } from '../../common/errors'
import type { UserCtx } from '../auth/access.service'

export type FeedbackRow = {
  id: string; kind: FeedbackInput['kind']; message: string; page: string; status: FeedbackStatus
  project_id: string | null; project_name: string | null; email: string | null; name: string | null
  created_at: string; screenshots: { position: number; name: string }[]
}

/** Raster signatures are checked as well as the declared type; SVG/HTML never reach our origin. */
export function feedbackImage(dataUrl: string) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl)
  if (!match) throw new DomainError('Choose a PNG, JPEG or WebP screenshot')
  const bytes = Buffer.from(match[2], 'base64'), type = match[1]
  if (!bytes.length || bytes.length > FEEDBACK_IMAGE_BYTES || bytes.toString('base64') !== match[2])
    throw new DomainError('Each screenshot must be 2 MB or smaller')
  const valid = type === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : type === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (!valid) throw new DomainError('The screenshot does not match its image type')
  return { bytes, type }
}

@Injectable()
export class FeedbackService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService) {}

  async submit({ user }: UserCtx, raw: FeedbackInput) {
    const input = feedbackInput.parse(raw)
    const images = input.screenshots.map(image => ({ ...feedbackImage(image.dataUrl), name: image.name }))
    await this.schema.ready()
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const existing = await client.query('SELECT user_id FROM lb_feedback WHERE id=$1', [input.id])
      if (existing.rows.length) {
        if (existing.rows[0].user_id !== user.id) throw new NotFound('Feedback not found')
        await client.query('COMMIT')
        return { id: input.id }
      }
      if (input.projectId) {
        const project = await client.query(`SELECT 1 FROM lb_projects p WHERE p.id=$1 AND ${inMemberWorkspace('p', '$2')}`, [input.projectId, user.id])
        if (!project.rows.length) throw new NotFound('Project not found')
      }
      const recent = await client.query(`SELECT count(*) AS n FROM lb_feedback WHERE user_id=$1 AND created_at>${nowPlus('-1 hour')}`, [user.id])
      if (recent.rows[0].n >= 10) throw new TooManyRequests('You have submitted 10 reports this hour. Please try again later.')
      await client.query(`INSERT INTO lb_feedback(id,user_id,project_id,kind,message,page) VALUES($1,$2,$3,$4,$5,$6)`,
        [input.id, user.id, input.projectId ?? null, input.kind, input.message, input.page])
      for (const [position, image] of images.entries()) await client.query(
        'INSERT INTO lb_feedback_images(feedback_id,position,name,content_type,bytes) VALUES($1,$2,$3,$4,$5)',
        [input.id, position, image.name, image.type, image.bytes])
      await client.query('COMMIT')
      return { id: input.id }
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }

  async list(ctx: UserCtx, status?: FeedbackStatus, offset = 0) {
    this.admin(ctx)
    await this.schema.ready()
    const result = await this.pool.query(`SELECT f.*, u.email, u.name, p.name AS project_name,
      coalesce((SELECT json_group_array(json_object('position',i.position,'name',i.name))
        FROM (SELECT position, name FROM lb_feedback_images WHERE feedback_id=f.id ORDER BY position) i),'[]') AS screenshots
      FROM lb_feedback f LEFT JOIN "user" u ON u.id=f.user_id
      LEFT JOIN lb_projects p ON p.id=f.project_id
      WHERE ($1 IS NULL OR f.status=$1) ORDER BY f.created_at DESC,f.id DESC LIMIT 21 OFFSET $2`, [status ?? null, offset])
    return { rows: result.rows.slice(0,20).map((r) => Object.assign(r, { screenshots: json(r.screenshots, []) })) as FeedbackRow[], hasMore: result.rows.length > 20 }
  }

  async setStatus(ctx: UserCtx, id: string, status: FeedbackStatus) {
    this.admin(ctx)
    await this.schema.ready()
    const result = await this.pool.query(`UPDATE lb_feedback SET status=$2,updated_at=${NOW} WHERE id=$1 RETURNING id`, [id, feedbackStatus.parse(status)])
    if (!result.rows.length) throw new NotFound('Feedback not found')
  }

  async image({ user }: UserCtx, id: string, position: number) {
    await this.schema.ready()
    const result = await this.pool.query(`SELECT i.bytes,i.content_type FROM lb_feedback_images i
      JOIN lb_feedback f ON f.id=i.feedback_id WHERE f.id=$1 AND i.position=$2 AND (f.user_id=$3 OR $4 = 1)`, [id, position, user.id, bool(user.isAdmin)])
    if (!result.rows.length) throw new NotFound('Screenshot not found')
    const row = result.rows[0]
    return { bytes: Buffer.from(row.bytes as Uint8Array), content_type: String(row.content_type) }
  }

  private admin({ user }: UserCtx) { if (!user.isAdmin) throw new Forbidden('Admin access required') }
}
