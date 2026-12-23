import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { teamProfileInput } from '@lovbase/core/teams'
import { TeamProfileService, svc } from '@lovbase/api'
import { requireUser, requireWorkspace } from './_ctx'

// ── What the workspace says about its team ──
// Optional, all of it. The home page suggests from it and the agent builds with it in mind.

export const getTeam = createServerFn()
  .validator((d: { workspaceId: string }) => d)
  .handler(async ({ data }) => {
  const { user } = await requireWorkspace(data.workspaceId)
  return (await svc(TeamProfileService)).get(user.workspace.id)
})

export const saveTeam = createServerFn({ method: 'POST' })
  .validator(teamProfileInput.partial().extend({ workspaceId: z.string().min(1).max(64).optional() }))
  .handler(async ({ data: { workspaceId, ...data } }) => {
    const { user } = workspaceId ? await requireWorkspace(workspaceId) : await requireUser()
    return (await svc(TeamProfileService)).save(user.workspace.id, data)
  })
