import { createServerFn } from '@tanstack/react-start'
import { teamProfileInput } from '@lovbase/core/teams'
import { TeamProfileService, svc } from '@lovbase/api'
import { requireUser } from './_ctx'

// ── What the account says about its team ──
// Optional, all of it. The home page suggests from it and the agent builds with it in mind.

export const getTeam = createServerFn().handler(async () => {
  const { user } = await requireUser()
  return (await svc(TeamProfileService)).get(user.id)
})

export const saveTeam = createServerFn({ method: 'POST' })
  .validator(teamProfileInput.partial())
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    return (await svc(TeamProfileService)).save(user.id, data)
  })
