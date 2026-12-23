import type { Pool } from '../../src/database/pool.provider'
import { personalWorkspace, type Actor, type WorkspaceId } from '../../src/modules/workspaces/workspace.types'

/** A person with their personal workspace, which has their id. `billing` is what is set on the workspace. */
export async function addPerson(pool: Pick<Pool, 'query'>, id: string, billing: Record<string, unknown> = {}): Promise<WorkspaceId> {
  await pool.query('INSERT INTO "user"(id,name,email) VALUES($1,$1,$2)', [id, `${id}@test.invalid`])
  const columns = Object.keys(billing)
  if (columns.length)
    await pool.query(`UPDATE lb_workspaces SET ${columns.map((c, i) => `${c}=$${i + 2}`).join(',')} WHERE id=$1`, [id, ...Object.values(billing)])
  return personalWorkspace(id)
}

/** The person at work in their own workspace. */
export const alone = (userId: string): Actor => ({ userId, workspaceId: personalWorkspace(userId) })
