import type { Queryable } from '../../database/pool.provider'
import { bool } from '../../database/sql'
import { NotFound } from '../../common/errors'
import type { Project } from '../projects/project.types'

/** The project, if it was made from this template; the template's own error code otherwise. */
export async function templateProject(
  pool: Queryable,
  projectId: string,
  templateId: string,
  notFound: string,
): Promise<Pick<Project, 'id' | 'workspace_id' | 'read_only'>> {
  const r = await pool.query(
    `SELECT p.id, p.workspace_id, p.read_only FROM lb_projects p
       JOIN lb_template_instances t ON t.project_id = p.id
      WHERE p.id = $1 AND t.template_id = $2 AND t.version = 1`,
    [projectId, templateId],
  )
  if (!r.rows[0]) throw new NotFound(notFound)
  return { ...r.rows[0], read_only: bool(r.rows[0].read_only) }
}
