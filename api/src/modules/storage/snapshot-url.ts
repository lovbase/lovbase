import { snapshotHost } from '@lovbase/sandbox/snapshot-auth'
import type { ConfigService } from '../../config/config.service'

/** Where a build is served from on this site, and so the base its asset URLs have to carry. */
export const snapshotBase = (appId: string) => `/api/snap/${appId}/`

/**
 * An app's stored build on its own short-lived origin. The build keeps its `/api/snap/<id>/` base
 * there too, so the same files work behind the ownership check and on the isolated host.
 */
export async function snapshotUrl(cfg: ConfigService, appId: string, rel = '') {
  return new URL(`${snapshotBase(appId)}${rel}`, cfg.appUrl(await snapshotHost(appId, cfg.env.SANDBOX_INTERNAL_TOKEN)))
}
