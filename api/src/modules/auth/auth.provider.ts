import { betterAuth } from 'better-auth'
import { captcha } from 'better-auth/plugins'
import type { Container } from '../../di'
import { ConfigService } from '../../config/config.service'
import { PLATFORM_POOL, type Pool } from '../../database/pool.provider'
import { authDatabase } from './auth-dialect'

export const BETTER_AUTH = Symbol('BETTER_AUTH')
type FullAuth = ReturnType<typeof betterAuth>
/** The part of Better Auth the app uses; see `settledAuth` for why it is not the instance itself. */
export type BetterAuth = { api: Pick<FullAuth['api'], 'getSession'>; handler: FullAuth['handler'] }

/** Better Auth owns sessions, passwords and OAuth; its tables are created by SchemaService. */
export function provideAuth(c: Container) {
  c.provide(BETTER_AUTH, (di) => settledAuth(() => createAuth(di.get(ConfigService), di.get<Pool>(PLATFORM_POOL))))
}

/**
 * Better Auth starts setting itself up the moment it is created and keeps the promise. In a Worker
 * that promise belongs to the request that created it: if that visitor leaves first it never
 * settles, and every signed-in request of the isolate fails from then on. So, as with the schema
 * (SchemaService.ready), only an instance that finished is kept. Requests that overlap before
 * then each make their own.
 */
export function settledAuth(create: () => BetterAuth & { $context: Promise<unknown> }): BetterAuth {
  let settled: BetterAuth | null = null
  const get = async () => {
    if (settled) return settled
    const auth = create()
    await auth.$context
    return settled ??= auth
  }
  return {
    api: { getSession: (async (input: never) => (await get()).api.getSession(input)) as BetterAuth['api']['getSession'] },
    handler: async (req) => (await get()).handler(req),
  }
}

export function createAuth(cfg: ConfigService, pool: Pool) {
  return betterAuth({
      // SQLite through the platform pool (see auth-dialect.ts).
      database: authDatabase(pool),
      secret: cfg.env.BETTER_AUTH_SECRET,
      baseURL: cfg.env.BETTER_AUTH_URL,
      // A deployment usually has more than one hostname — the platform's and the real domain —
      // and only the canonical one is trusted unless the others are named.
      trustedOrigins: cfg.trustedOrigins,
      emailAndPassword: { enabled: true },
      // Someone who signed up with a password and later clicks "continue with GitHub" is the same
      // person, and Better Auth's default is to refuse (`account_not_linked`) rather than to join
      // the two. GitHub and Google both verify the email they report, so an OAuth identity that
      // carries the same address may attach to the existing user.
      //
      // `requireLocalEmailVerified` is on by default and refuses to link while the *local* user's
      // email is unverified — which is every password account here, since nothing sends a
      // verification mail. The provider is the one vouching for the address, and only trusted
      // ones may link, so the local flag adds nothing but the refusal.
      account: { accountLinking: { enabled: true, trustedProviders: ['github', 'google'], requireLocalEmailVerified: false } },
      // Behind Cloudflare (or any reverse proxy), the socket address is the proxy's. Without this,
      // Better Auth cannot tell callers apart and rate limiting degrades to one shared bucket.
      advanced: { ipAddress: { ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for'] } },
      // Each provider appears only when both halves of its credentials are set; the sign-in page
      // asks `authOptions` which buttons to draw, so a half-configured provider is invisible
      // rather than a button that fails.
      socialProviders: {
        ...(cfg.authOptions.github
          ? { github: { clientId: cfg.env.GITHUB_CLIENT_ID!, clientSecret: cfg.env.GITHUB_CLIENT_SECRET! } }
          : {}),
        ...(cfg.authOptions.google
          ? { google: { clientId: cfg.env.GOOGLE_CLIENT_ID!, clientSecret: cfg.env.GOOGLE_CLIENT_SECRET! } }
          : {}),
      },
      // Turnstile on the email endpoints (sign-up, sign-in, password reset — the plugin's default
      // list). The browser sends the widget's token as `x-captcha-response`; a request without a
      // valid one is refused before a password is ever checked. Social sign-in is not gated: the
      // provider already did that work.
      plugins: cfg.authOptions.turnstileSiteKey
        ? [captcha({ provider: 'cloudflare-turnstile', secretKey: cfg.env.TURNSTILE_SECRET_KEY! })]
        : [],
    })
}
