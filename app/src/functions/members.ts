import { createServerFn } from '@tanstack/react-start'
import { AppMembersService, svc, type AccessMode, type Role } from '@lovbase/api'
import { requireProject } from './_ctx'

// ── Who may use a project's published apps ──
// Public, or members only; and the members themselves. The owner manages them here, in Lovbase;
// an admin member can do the same from inside the app through the data API.

export const appAccess = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    const members = await svc(AppMembersService)
    const [mode, list, limit, supported] = await Promise.all([
      members.access(project.id), members.list(project.id), members.limit(project), members.supportsMembers(project.id),
    ])
    return { mode, members: list, limit, supported }
  })

export const setAppAccess = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; mode: AccessMode }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    return (await svc(AppMembersService)).setAccess(project.id, data.mode)
  })

export const addAppMember = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; username: string; password: string; role: Role; name?: string }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    const { projectId: _, ...input } = data
    return (await svc(AppMembersService)).create(project, input)
  })

export const updateAppMember = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; memberId: string; name?: string; role?: Role; password?: string }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    const { projectId: _, memberId, ...patch } = data
    return (await svc(AppMembersService)).update(project.id, memberId, patch)
  })

export const removeAppMember = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; memberId: string }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    await (await svc(AppMembersService)).remove(project.id, data.memberId)
    return { ok: true }
  })
