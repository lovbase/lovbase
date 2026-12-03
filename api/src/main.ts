import 'reflect-metadata'
import express from 'express'
import { createApi } from './bootstrap'
import { ConfigService } from './config/config.service'
import { Logger } from './common/logger'

// Standalone mode: the API as its own service, with no web app in front of it. The single-process
// deployment (app/server.mjs) calls createApi() instead — same routes, one port.
const app = express()
app.set('trust proxy', true)
const api = await createApi({ express: app })
app.use(api.express())
const port = api.get(ConfigService).env.PORT
app.listen(port, '0.0.0.0', () => new Logger('api').log(`listening on :${port}`))
