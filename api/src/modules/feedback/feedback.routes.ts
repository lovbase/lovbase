import { Hono } from 'hono'
import type { Container } from '../../di'
import { requireSession, type HttpEnv } from '../../http/kit'
import { NotFound } from '../../common/errors'
import { FeedbackService } from './feedback.service'

export function feedbackRoutes(c: Container) {
  const feedback = c.get(FeedbackService)
  return new Hono<HttpEnv>().get('/:id/images/:position', requireSession(c), async (ctx) => {
    const position = ctx.req.param('position')
    if (!/^[0-2]$/.test(position)) throw new NotFound('Screenshot not found')
    const image = await feedback.image(ctx.get('user'), ctx.req.param('id'), Number(position))
    return new Response(new Uint8Array(image.bytes), { headers: {
      'Content-Type': image.content_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } })
  })
}
