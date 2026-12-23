import { Injectable } from '../../di'
import { buildRequestInput, buildRequestStatus, type BuildRequestInput, type BuildRequestStatus } from '@lovbase/core/build-requests'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { NOW, nowPlus } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { DomainError, Forbidden, NotFound, TooManyRequests } from '../../common/errors'
import type { UserCtx } from '../auth/access.service'

export type BuildRequestRow = { id: string; email: string; need: string; status: BuildRequestStatus; created_at: string }

const PER_EMAIL_A_DAY = 3
/** The form is public. This bounds what a script can write, not what a good day would bring. */
const ALL_AN_HOUR = 60

@Injectable()
export class BuildRequestsService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly cfg: ConfigService,
  ) {}

  /** Open to anyone, so the captcha is checked here: there is no session to hold a caller to. */
  async submit(raw: BuildRequestInput, captcha: string) {
    const input = buildRequestInput.parse(raw)
    await this.challenge(captcha)
    await this.schema.ready()
    const known = await this.pool.query('SELECT 1 FROM lb_build_requests WHERE id=$1', [input.id])
    if (known.rows.length) return { ok: true }
    const recent = (await this.pool.query(
      `SELECT (SELECT count(*) FROM lb_build_requests WHERE created_at>${nowPlus('-1 hour')}) AS everyone,
              (SELECT count(*) FROM lb_build_requests WHERE email=$1 AND created_at>${nowPlus('-1 day')}) AS theirs`,
      [input.email])).rows[0]
    if (recent.theirs >= PER_EMAIL_A_DAY || recent.everyone >= ALL_AN_HOUR)
      throw new TooManyRequests('Too many requests. Please try again later.')
    await this.pool.query('INSERT INTO lb_build_requests(id,email,need) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',
      [input.id, input.email, input.need])
    return { ok: true }
  }

  async list(ctx: UserCtx, offset = 0) {
    this.admin(ctx)
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT id,email,need,status,created_at FROM lb_build_requests ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET $1`, [offset])
    return { rows: r.rows.slice(0, 20) as BuildRequestRow[], hasMore: r.rows.length > 20 }
  }

  async setStatus(ctx: UserCtx, id: string, status: BuildRequestStatus) {
    this.admin(ctx)
    await this.schema.ready()
    const r = await this.pool.query(`UPDATE lb_build_requests SET status=$2,updated_at=${NOW} WHERE id=$1 RETURNING id`,
      [id, buildRequestStatus.parse(status)])
    if (!r.rows.length) throw new NotFound('Request not found')
  }

  private async challenge(token: string) {
    if (!this.cfg.authOptions.turnstileSiteKey) return
    let passed = false
    try {
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret: this.cfg.env.TURNSTILE_SECRET_KEY!, response: token }),
        signal: AbortSignal.timeout(8_000),
      })
      passed = ((await res.json()) as { success?: boolean }).success === true
    } catch { /* unreachable or unreadable: not passed, and the visitor may try again */ }
    if (!passed) throw new DomainError('The check that you are not a robot did not pass. Please try again.')
  }

  private admin({ user }: UserCtx) { if (!user.isAdmin) throw new Forbidden('Admin access required') }
}
