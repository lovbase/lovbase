import { Hono } from 'hono'
import { Readable } from 'node:stream'
import type { Container } from '../../di'
import type { HttpEnv } from '../../http/kit'
import { AccessService } from '../auth/access.service'
import { ExportsService } from './exports.service'

export function exportsRoutes(c: Container) {
  const access = c.get(AccessService), exports = c.get(ExportsService)
  return new Hono<HttpEnv>().get('/:format', async (ctx) => {
    const id = ctx.req.param('projectId') ?? ''
    const format = ctx.req.param('format')
    const project = await access.requireProject(ctx.req.raw.headers, id)
    if (format !== 'sql' && format !== 'source') return ctx.body(null, 404)
    const stream = format === 'sql' ? await exports.sql(project) : await exports.source(project)
    return new Response(Readable.toWeb(stream) as ReadableStream, { headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': format === 'sql' ? 'application/sql; charset=utf-8' : 'application/zip',
      'Content-Disposition': `attachment; filename="${id}.${format === 'sql' ? 'sql' : 'zip'}"`,
    } })
  })
}
