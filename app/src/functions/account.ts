import { DataUsageService, LimitsService } from '@lovbase/api'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import {
  BillingService, ConfigService, CreditsService, CryptoService, LlmService, OverageService, UserSettingsService, svc,
} from '@lovbase/api'
import { currentUser, requireOwner, requireUser, requireWorkspace } from './_ctx'

const inWorkspace = z.object({ workspaceId: z.string().min(1).max(64) })

// ── Settings (BYOK) ──

export const getSettings = createServerFn()
  .validator(inWorkspace)
  .handler(async ({ data }) => {
  const { user } = await requireWorkspace(data.workspaceId)
  const llm = await svc(LlmService)
  const s = await (await svc(UserSettingsService)).get(user.id)
  const cfg = await llm.configFor({ userId: user.id, workspaceId: user.workspace.id })
  return {
    user,
    canByok: await llm.canByok(user.workspace.id),
    // A stored key encrypted under a previous BETTER_AUTH_SECRET can never be read again; say so
    // instead of letting it look like the key is working.
    keyUnreadable: await llm.byokUnreadable(user.id),
    baseUrl: s?.llm_base_url ?? '',
    model: s?.llm_model ?? '',
    hasKey: !!s?.llm_api_key_enc,
    effective: llm.describe(cfg),
    platformAvailable: cfg?.source === 'platform' || (!!cfg && !s),
  }
})

export const saveSettings = createServerFn({ method: 'POST' })
  .validator((d: { workspaceId: string; baseUrl: string; apiKey: string; model: string }) => {
    const baseUrl = d.baseUrl.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('The baseURL has to start with http(s)://')
    if (!d.model.trim()) throw new Error('The model name cannot be empty')
    return { workspaceId: String(d.workspaceId), baseUrl, apiKey: d.apiKey.trim(), model: d.model.trim() }
  })
  .handler(async ({ data }) => {
    const { user } = await requireWorkspace(data.workspaceId)
    if (!(await (await svc(LlmService)).canByok(user.workspace.id))) throw new Error('LIMIT:Bringing your own model is a feature of the Pro plan and above')
    const settings = await svc(UserSettingsService)
    const prev = await settings.get(user.id)
    // Empty key field on save = keep the stored key.
    const enc = data.apiKey ? await (await svc(CryptoService)).encrypt(data.apiKey) : prev?.llm_api_key_enc ?? null
    await settings.save(user.id, { llm_base_url: data.baseUrl, llm_api_key_enc: enc, llm_model: data.model })
    return { ok: true }
  })

/** BYOK: the model list at the user's endpoint, with the key in the form or the saved one. */
export const listMyModels = createServerFn({ method: 'POST' })
  .validator(inWorkspace.extend({
    baseUrl: z.string().trim().transform((s) => s.replace(/\/+$/, '')).pipe(z.string().regex(/^https:\/\//, 'The baseURL has to start with https://')),
    apiKey: z.string().trim().max(500),
  }))
  .handler(async ({ data }) => {
    const { user } = await requireWorkspace(data.workspaceId)
    return (await svc(LlmService)).userCatalog({ userId: user.id, workspaceId: user.workspace.id }, data.baseUrl, data.apiKey)
  })

export const clearSettings = createServerFn({ method: 'POST' }).handler(async () => {
  const { user } = await requireUser()
  await (await svc(UserSettingsService)).clear(user.id)
  return { ok: true }
})

// ── Usage and billing ──

/** Balance, recent usage and what went into the wallet: everything the billing panel shows. */
export const myCredits = createServerFn()
  .validator(inWorkspace)
  .handler(async ({ data }) => {
  const { user } = await requireWorkspace(data.workspaceId)
  const workspaceId = user.workspace.id
  const credits = await svc(CreditsService)
  // A new account sees its welcome credits on the first look, not only after its first turn.
  await credits.ensureWelcome(workspaceId)
  const [balance, rows, grants] = await Promise.all([
    credits.balanceOf(workspaceId), credits.usageOf(workspaceId, 30), credits.grantsOf(workspaceId, 5),
  ])
  const billing = await svc(BillingService)
  return { balance, rows, grants, billing: billing.availability, subscription: await billing.subscriptionOf(workspaceId) }
})

/** Public input is limited to product choices; return URLs always come from server config. */
export const startCheckout = createServerFn({ method: 'POST' })
  .validator(inWorkspace.extend({ plan: z.literal('pro'), yearly: z.boolean().default(false), returnPath: z.string().optional() }))
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    return { url: await (await svc(BillingService)).checkoutUrl(user.workspace.id, user.email, data.plan, data.yearly, data.returnPath) }
  })

/** How much usage past the plan may be billed each month, in credits; 0 turns it off. */
export const setSpendLimit = createServerFn({ method: 'POST' })
  .validator(inWorkspace.extend({ limit: z.number().int() }))
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    await (await svc(OverageService)).setLimit(user.workspace.id, data.limit)
    return { ok: true }
  })

export const billingPortal = createServerFn({ method: 'POST' })
  .validator(inWorkspace)
  .handler(async ({ data }) => {
    const { user } = await requireOwner(data.workspaceId)
    return { url: await (await svc(BillingService)).portalUrl(user.workspace.id) }
  })

export const paymentStatus = createServerFn({ method: 'POST' })
  .validator(z.object({ sessionId: z.string().regex(/^cs_[A-Za-z0-9_]+$/).max(255) }))
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    return await (await svc(BillingService)).checkoutStatus(user.id, data.sessionId)
  })

/**
 * Who is looking at a public page. The marketing pages render for everyone, so they may not
 * require a session; but a signed-in person who lands on /pricing should be offered the plan,
 * not the signup form they have already been through.
 */
export const viewer = createServerFn().handler(async () => {
  const me = await currentUser()
  const billing = (await svc(BillingService)).availability
  return me ? { signedIn: true as const, plan: me.workspace.plan as string, workspace: me.workspace, billing } : { signedIn: false as const, plan: null, workspace: null, billing }
})

/** What the sign-in page may offer. Public: it is read before anyone has signed in. */
export const authOptions = createServerFn().handler(async () => (await svc(ConfigService)).authOptions)

export const workspaceStorage = createServerFn()
  .validator(inWorkspace)
  .handler(async ({ data }) => {
  const { user } = await requireWorkspace(data.workspaceId)
  const [storage, dataApi] = await Promise.all([
    (await svc(LimitsService)).usage(user.workspace.id),
    (await svc(DataUsageService)).usage(user.workspace.id),
  ])
  return { ...storage, dataApi }
})
