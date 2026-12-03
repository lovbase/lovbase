import { createServerFn } from '@tanstack/react-start'
import { ProjectDataService, RowsService, SqlError, svc } from '@lovbase/api'
import { requireProject, sharedProject } from './_ctx'

// ── Row data (owner) ──

export const listRows = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; entityId: string }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    return (await svc(RowsService)).list(project, project.ir, data.entityId)
  })

export const insertRow = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; entityId: string; values: Record<string, unknown> }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    return (await svc(RowsService)).insert(project, project.ir, data.entityId, data.values)
  })

export const deleteRow = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; entityId: string; rowId: string }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    await (await svc(RowsService)).remove(project, project.ir, data.entityId, data.rowId)
    return { ok: true }
  })

// ── Shared app (public, token-scoped: read + add rows, never schema) ──

export const getSharedState = createServerFn()
  .validator((d: { token: string }) => d)
  .handler(async ({ data }) => {
    const p = await sharedProject(data.token)
    return { name: p.ir.appName, ir: p.ir }
  })

export const listSharedRows = createServerFn({ method: 'POST' })
  .validator((d: { token: string; entityId: string }) => d)
  .handler(async ({ data }) => {
    const p = await sharedProject(data.token)
    return (await svc(RowsService)).list(p, p.ir, data.entityId)
  })

export const insertSharedRow = createServerFn({ method: 'POST' })
  .validator((d: { token: string; entityId: string; values: Record<string, unknown> }) => d)
  .handler(async ({ data }) => {
    const p = await sharedProject(data.token)
    return (await svc(RowsService)).insert(p, p.ir, data.entityId, data.values)
  })

// ── Database client (owner): catalog, ad-hoc SQL (schema changes included), batched edits ──

export const dbTables = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    return { schema: 'main', tables: (await (await svc(ProjectDataService)).describe(project.id)).tables }
  })

export const dbQuery = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; sql: string; params?: unknown[] }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    const t0 = Date.now()
    try {
      const r = await (await svc(ProjectDataService)).query(project, data.sql, data.params ?? [], 'owner')
      return { ...r, rows: r.rows as any[], ms: Date.now() - t0, error: null as string | null }
    } catch (err) {
      if (err instanceof SqlError)
        return { rows: [], rowCount: 0, fields: [], truncated: false, kind: 'read' as const, ms: Date.now() - t0, error: err.message }
      throw err
    }
  })

export const dbCommit = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; statements: { sql: string; params?: unknown[] }[] }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    try {
      return { ...(await (await svc(ProjectDataService)).batch(project, data.statements, 'owner')), error: null as string | null }
    } catch (err) {
      if (err instanceof SqlError) return { affected: 0, error: err.message }
      throw err
    }
  })
