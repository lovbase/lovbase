import { z } from 'zod'

/**
 * Built for you: we make a team's first app from the spreadsheet or the process they have now.
 * Agreed and paid by hand, one request at a time, so nothing here charges anybody. The price is
 * for the first build only; hosting is whichever plan the workspace is on.
 */
export const BUILD_SERVICE = {
  /** USD, once, and only after the customer has used the app and wants to keep it. */
  price: 99,
  /** Rounds of changes included after the first version. */
  rounds: 2,
} as const

export const buildRequestInput = z.object({
  /** Made in the browser, so a retried submit is the same request. */
  id: z.string().uuid(),
  email: z.string().trim().toLowerCase().max(200).pipe(z.string().email()),
  need: z.string().trim().min(20).max(4000),
})
export const buildRequestStatus = z.enum(['new', 'talking', 'building', 'paid', 'closed'])
export type BuildRequestInput = z.infer<typeof buildRequestInput>
export type BuildRequestStatus = z.infer<typeof buildRequestStatus>
