import { Injectable } from '../../di'
import { ident } from '@lovbase/core/projectdb'
import type { IR } from '@lovbase/core/ir'
import { DomainError, NotFound } from '../../common/errors'
import { ProjectDataService } from '../projectdb/project-data.service'
import type { Project } from '../projects/project.types'

type ProjectRef = Pick<Project, 'id' | 'workspace_id' | 'read_only'>

/**
 * Row CRUD for the builder's table view and shared apps, by entity and field id (`table`,
 * `table.column`) rather than client-supplied names. Callers have already resolved the project
 * (and therefore authorization); rows only, never the schema.
 */
@Injectable()
export class RowsService {
  constructor(private readonly data: ProjectDataService) {}

  private table(ir: IR, entityId: string) {
    const e = ir.entities.find((x) => x.id === entityId)
    if (!e) throw new NotFound('unknown entity')
    return { e, ref: ident(e.dbName) }
  }

  /** The latest rows, newest first (insertion order). */
  async list(project: ProjectRef, ir: IR, entityId: string) {
    const { ref } = this.table(ir, entityId)
    return (await this.data.query(project, `SELECT * FROM ${ref} ORDER BY rowid DESC LIMIT 200`, [], 'app')).rows
  }

  async insert(project: ProjectRef, ir: IR, entityId: string, values: Record<string, unknown>) {
    const { e, ref } = this.table(ir, entityId)
    const cols: string[] = []
    const params: unknown[] = []
    for (const [fieldId, value] of Object.entries(values)) {
      const f = e.fields.find((x) => x.id === fieldId)
      if (!f || value === '' || value == null) continue
      cols.push(ident(f.dbName))
      params.push(f.type === 'number' ? Number(value) : value)
    }
    if (cols.length === 0) throw new DomainError('empty row')
    const placeholders = params.map((_, i) => `$${i + 1}`).join(', ')
    const r = await this.data.query(project, `INSERT INTO ${ref} (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`, params, 'app')
    return r.rows[0]
  }

  async remove(project: ProjectRef, ir: IR, entityId: string, rowId: string) {
    const { ref } = this.table(ir, entityId)
    await this.data.query(project, `DELETE FROM ${ref} WHERE id = $1`, [rowId], 'app')
  }
}
