import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { ComputersService, ConfigService, svc } from '@lovbase/api'
import { z } from 'zod'
import { requireUser } from './_ctx'

/** A connecting command carries a credential, so only this site may ask for one. */
async function checkOrigin() {
  const cfg = await svc(ConfigService)
  const origin = getRequest().headers.get('origin')
  if (!origin || (origin !== new URL(cfg.env.BETTER_AUTH_URL).origin && !cfg.trustedOrigins.includes(origin))) throw new Error('Invalid request origin')
}

export const getComputers = createServerFn().handler(async () => {
  setResponseHeader('Cache-Control', 'no-store')
  return (await svc(ComputersService)).list(await requireUser())
})

export const createComputerCode = createServerFn({ method: 'POST' }).handler(async () => {
  setResponseHeader('Cache-Control', 'no-store')
  const ctx = await requireUser()
  await checkOrigin()
  return (await svc(ComputersService)).createCode(ctx)
})

export const disconnectComputer = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().min(1).max(64) }))
  .handler(async ({ data }) => {
    const ctx = await requireUser()
    await checkOrigin()
    return (await svc(ComputersService)).disconnect(ctx, data.id)
  })
