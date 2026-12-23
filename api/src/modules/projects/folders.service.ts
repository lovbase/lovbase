import type { WorkspaceId } from '../workspaces/workspace.types'
import { Injectable } from '../../di'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { randomId } from '../../common/ids'
import { NotFound } from '../../common/errors'

export type Folder = { id: string; workspace_id: string; name: string; created_at: string }

/** One level of folders per owner; a project sits in at most one. Ownership is in every WHERE clause. */
@Injectable()
export class FoldersService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService) {}

  async list(workspaceId: WorkspaceId): Promise<Folder[]> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_folders WHERE workspace_id = $1 ORDER BY name`, [workspaceId])
    return r.rows as Folder[]
  }

  async create(workspaceId: WorkspaceId, name: string): Promise<Folder> {
    await this.schema.ready()
    const r = await this.pool.query(
      `INSERT INTO lb_folders (id, workspace_id, name) VALUES ($1, $2, $3) RETURNING *`, ['d' + randomId(11), workspaceId, name])
    return r.rows[0] as Folder
  }

  async rename(workspaceId: WorkspaceId, id: string, name: string) {
    await this.pool.query(`UPDATE lb_folders SET name = $3 WHERE id = $1 AND workspace_id = $2`, [id, workspaceId, name])
  }

  async remove(workspaceId: WorkspaceId, id: string) {
    await this.pool.query(`DELETE FROM lb_folders WHERE id = $1 AND workspace_id = $2`, [id, workspaceId])
  }

  async moveProject(workspaceId: WorkspaceId, projectId: string, folderId: string | null) {
    if (folderId) {
      const f = await this.pool.query(`SELECT 1 FROM lb_folders WHERE id = $1 AND workspace_id = $2`, [folderId, workspaceId])
      if (f.rows.length === 0) throw new NotFound('Folder not found')
    }
    await this.pool.query(`UPDATE lb_projects SET folder_id = $3 WHERE id = $1 AND workspace_id = $2`, [projectId, workspaceId, folderId])
  }

  async starProject(workspaceId: WorkspaceId, projectId: string, starred: boolean) {
    await this.pool.query(`UPDATE lb_projects SET starred = $3 WHERE id = $1 AND workspace_id = $2`, [projectId, workspaceId, starred])
  }
}
