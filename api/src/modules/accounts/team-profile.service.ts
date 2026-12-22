import { Injectable } from '../../di'
import { EMPTY_TEAM, teamProfileInput, type TeamProfile } from '@lovbase/core/teams'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { NOW } from '../../database/sql'

@Injectable()
export class TeamProfileService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService) {}

  async get(userId: string): Promise<TeamProfile> {
    await this.schema.ready()
    const r = await this.pool.query('SELECT name, kind, currency, about FROM lb_team_profiles WHERE user_id = $1', [userId])
    if (!r.rows[0]) return EMPTY_TEAM
    // A kind or currency that has since left the list reads as unset instead of failing the page.
    const { kind, currency } = teamProfileInput.shape
    const row = r.rows[0]
    return { name: row.name, about: row.about, kind: kind.catch(null).parse(row.kind), currency: currency.catch(null).parse(row.currency) }
  }

  /** Changes only the fields it is given, so picking a kind on the home page keeps the rest. */
  async save(userId: string, patch: Partial<TeamProfile>): Promise<TeamProfile> {
    const next = teamProfileInput.parse({ ...(await this.get(userId)), ...patch })
    await this.pool.query(
      `INSERT INTO lb_team_profiles (user_id, name, kind, currency, about) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET name = $2, kind = $3, currency = $4, about = $5, updated_at = ${NOW}`,
      [userId, next.name, next.kind, next.currency, next.about])
    return next
  }
}
