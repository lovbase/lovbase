import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { ConfigService, WorkspacesService, svc } from '@lovbase/api'
import { currentUser, requireOwner, requireUser, requireWorkspace } from './_ctx'

// ── Workspaces and who is in them ──
// A workspace owns projects and pays for what is done in them. Its owners manage billing and
// members; its members build. Each call names the workspace, because the active one may have
// changed in another tab since the page was drawn.

const workspaceId = z.string().min(1).max(64)
const name = z.string().trim().min(1, 'Name the workspace').max(60)
const role = z.enum(['owner', 'member'])
const token = z.string().regex(/^[A-Za-z0-9_-]{32}$/)

export const switchWorkspace = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId }))
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    return (await svc(WorkspacesService)).switchTo(user.id, data.workspaceId)
  })

/** The new workspace is the active one from here on. */
export const createWorkspace = createServerFn({ method: 'POST' })
  .validator(z.object({ name }))
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    return (await svc(WorkspacesService)).create(user.id, data.name)
  })

export const renameWorkspace = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId, name }))
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    await (await svc(WorkspacesService)).rename(user.workspace, data.name)
    return { ok: true }
  })

export const deleteWorkspace = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId }))
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    await (await svc(WorkspacesService)).remove(user.workspace)
    return { ok: true }
  })

export const workspaceMembers = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId }))
  .handler(async ({ data }) => {
    const { user } = await requireWorkspace(data.workspaceId)
    const workspaces = await svc(WorkspacesService)
    const [members, invite] = await Promise.all([workspaces.members(user.workspace), workspaces.inviteOf(user.workspace)])
    return { workspace: user.workspace, me: user.id, members, invite }
  })

export const setMemberRole = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId, userId: z.string().min(1).max(64), role }))
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    await (await svc(WorkspacesService)).setRole(user.workspace, data.userId, data.role)
    return { ok: true }
  })

/** An owner removes someone, or anyone leaves. */
export const removeWorkspaceMember = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId, userId: z.string().min(1).max(64) }))
  .handler(async ({ data }) => {
    const { user } = await requireWorkspace(data.workspaceId)
    await (await svc(WorkspacesService)).removeMember(user.workspace, user.id, data.userId)
    return { ok: true }
  })

/** The link is only ever in this answer: the database keeps its hash. */
export const createWorkspaceInvite = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId }))
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    const { token, expiresAt } = await (await svc(WorkspacesService)).createInvite(user.workspace, user.id)
    return { url: new URL(`/invite/${token}`, (await svc(ConfigService)).env.BETTER_AUTH_URL).href, expiresAt }
  })

export const revokeWorkspaceInvite = createServerFn({ method: 'POST' })
  .validator(z.object({ workspaceId }))
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    await (await svc(WorkspacesService)).revokeInvite(user.workspace)
    return { ok: true }
  })

/** What the invitation page says. Someone signed out only learns that they must sign in first. */
export const getInvite = createServerFn({ method: 'POST' })
  .validator(z.object({ token: z.string().max(200) }))
  .handler(async ({ data }) => {
    const user = await currentUser()
    if (!user) return { state: 'signedOut' as const }
    const parsed = token.safeParse(data.token)
    const invite = parsed.success ? await (await svc(WorkspacesService)).invite(user.id, parsed.data).catch(() => null) : null
    return invite ? { state: 'open' as const, email: user.email, ...invite } : { state: 'gone' as const }
  })

export const acceptInvite = createServerFn({ method: 'POST' })
  .validator(z.object({ token }))
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    return (await svc(WorkspacesService)).accept(user.id, data.token)
  })
