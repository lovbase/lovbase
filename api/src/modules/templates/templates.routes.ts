import { Hono, type Next } from 'hono'
import type { Container } from '../../di'
import { assertCanWrite, readJson, requireWorkspace, type Ctx, type HttpEnv } from '../../http/kit'
import { DATA_CORS } from '../../common/cors'
import { LimitsService } from '../limits/limits.service'
import { AccountsService } from '../accounts/accounts.service'
import { InventoryService } from './inventory.service'
import { Product3dService } from './product-3d.service'
import { LedgerService } from './ledger.service'
import type { CallOptions } from '../projectdb/project-data.service'

type Commands = {
  read(projectId: string, opts: CallOptions): Promise<unknown>
  command(projectId: string, input: never, opts: CallOptions): Promise<unknown>
}

/** Reached with the workspace token from apps: counted against the owner's data API allowance. */
const METERED: CallOptions = { metered: true }

/** Set before the work, so an error response is readable by the generated app's origin too. */
async function cors(ctx: Ctx, next: Next) {
  for (const [k, v] of Object.entries(DATA_CORS)) ctx.header(k, v)
  await next()
}

/** A template's own data endpoint: read its state, or apply one command to it. */
function commandRoutes(c: Container, service: Commands, invalid: string) {
  const limits = c.get(LimitsService), accounts = c.get(AccountsService)
  return new Hono<HttpEnv>()
    .options('/', () => new Response(null, { status: 204, headers: DATA_CORS }))
    .get('/', requireWorkspace(c), cors, async (ctx) => ctx.json(await service.read(ctx.get('workspace').id, METERED), 200, DATA_CORS))
    .post('/', requireWorkspace(c), cors, async (ctx) => {
      const workspace = ctx.get('workspace')
      assertCanWrite(ctx.get('caller'))
      const account = await accounts.get(workspace.owner_id)
      await limits.assertWithinQuota(workspace.id, account?.plan ?? 'free')
      return ctx.json(await service.command(workspace.id, await readJson<never>(ctx.req.raw, invalid), METERED), 200, DATA_CORS)
    })
}

export const inventoryRoutes = (c: Container) =>
  commandRoutes(c, c.get(InventoryService) as unknown as Commands, 'Invalid inventory command')
export const product3dRoutes = (c: Container) =>
  commandRoutes(c, c.get(Product3dService) as unknown as Commands, 'Invalid product configuration command')
export const ledgerRoutes = (c: Container) =>
  commandRoutes(c, c.get(LedgerService) as unknown as Commands, 'Invalid ledger command')
