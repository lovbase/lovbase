/** The public repository. `||`, not `??`: the deploy workflow passes an unset variable as ''. */
export const GITHUB_URL = import.meta.env.VITE_GITHUB_URL || 'https://github.com/lovbase/lovbase'

/** Lovbase is open source; the site says so and links the text. `core/` alone is MIT. */
export const LICENSE_NAME = 'AGPL-3.0'
export const LICENSE_URL = `${GITHUB_URL}/blob/HEAD/LICENSE`

/** Below this the number argues against us, so the button stands without it. */
export const STARS_SHOWN_FROM = 50

/**
 * The star count for the button, or null to leave it out. Counted once per deploy
 * (`VITE_GITHUB_STARS`, .github/workflows/deploy.yml), so no visitor's browser calls GitHub.
 */
export function starLabel(count = Number(import.meta.env.VITE_GITHUB_STARS)): string | null {
  if (!Number.isFinite(count) || count < STARS_SHOWN_FROM) return null
  return count < 1000 ? String(count) : `${(Math.floor(count / 100) / 10).toFixed(1).replace(/\.0$/, '')}k`
}
