import 'reflect-metadata'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadLocalEnv } from './config/local-env'

// Vite loads app/.env for the Web process. The Worker is a separate Node process, so load the
// same local file before importing any services that construct ConfigService. Production
// injects non-empty variables directly and therefore always wins over this development fallback.
loadLocalEnv(resolve(dirname(fileURLToPath(import.meta.url)), '../../app/.env'))

const [{ Logger }, { createContainer }, { ConfigService }, { WORKER_PROVIDERS }] = await Promise.all([
  import('./common/logger'),
  import('./bootstrap'),
  import('./config/config.service'),
  import('./providers'),
])

const container = await createContainer().init(WORKER_PROVIDERS)
container.enableShutdownHooks()
const cfg = container.get(ConfigService)
const envModelConfigured = !!(
  (cfg.env.LLM_BASE_URL && cfg.env.LLM_MODEL) || cfg.env.ANTHROPIC_API_KEY
)
new Logger('worker').log(`job worker started; environment model ${envModelConfigured ? 'configured' : 'not configured'}`)
