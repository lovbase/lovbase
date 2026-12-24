import { isNotFound, isRedirect } from '@tanstack/react-router'
import { createCsrfMiddleware, createMiddleware, createStart } from '@tanstack/react-start'

/**
 * Server functions are same-origin RPC endpoints: any page on the internet can POST to one, and
 * the browser will attach the session cookie. Without this check a hostile page could create
 * projects, run SQL through the workspace role, or spend credits as whoever is logged in.
 *
 * Scoped to `serverFn` because the data API and the Stripe webhook authenticate with tokens and
 * signatures rather than cookies, so a cross-site restriction there would only break them.
 *
 * Leaving it out also cost the dev server: the missing-middleware warning fires per module
 * instance, Vite echoes each `console.warn` back with its own prefix, and the two compound into
 * a log that ate 18 million lines and the heap with it in about two minutes.
 */
const csrf = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === 'serverFn' })

/**
 * A server function that throws answers 500 and the framework writes nothing down, so a broken page
 * left no trace in the Worker's log. Refusals (DomainError has a status below 500), redirects and
 * not-founds are answers, not failures. What the caller sent is never logged.
 */
const logFailures = createMiddleware({ type: 'function' }).server(async ({ next, serverFnMeta }) => {
  try {
    return await next()
  } catch (err) {
    const status = (err as { status?: unknown } | null)?.status
    if (!isRedirect(err) && !isNotFound(err) && !(typeof status === 'number' && status < 500))
      console.error(`[server-fn] ${serverFnMeta?.name ?? 'unknown'} failed`, err instanceof Error ? err.stack ?? err.message : String(err))
    throw err
  }
})

export const startInstance = createStart(() => ({
  requestMiddleware: [csrf],
  functionMiddleware: [logFailures],
}))
