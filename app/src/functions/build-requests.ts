import { createServerFn } from '@tanstack/react-start'
import { BuildRequestsService, svc } from '@lovbase/api'
import { buildRequestInput, buildRequestStatus } from '@lovbase/core/build-requests'
import { z } from 'zod'
import { requireAdmin } from './_ctx'

/** Public on purpose: asking for help should not take an account. */
export const submitBuildRequest = createServerFn({ method: 'POST' })
  .validator(z.object({ request: buildRequestInput, captcha: z.string().max(4096).default('') }))
  .handler(async ({ data }) => (await svc(BuildRequestsService)).submit(data.request, data.captcha))

export const adminBuildRequests = createServerFn({ method: 'POST' })
  .validator(z.object({ offset: z.number().int().min(0).max(100000).default(0) }))
  .handler(async ({ data }) => (await svc(BuildRequestsService)).list(await requireAdmin(), data.offset))

export const adminBuildRequestStatus = createServerFn({ method: 'POST' })
  .validator(z.object({ id: z.string().uuid(), status: buildRequestStatus }))
  .handler(async ({ data }) => {
    await (await svc(BuildRequestsService)).setStatus(await requireAdmin(), data.id, data.status)
    return { ok: true }
  })
