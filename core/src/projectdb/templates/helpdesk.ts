import type { TemplateHandler } from './index'

// Not yet ported from the Postgres implementation (api/src/modules/templates/helpdesk-model.ts).
export const helpdesk: TemplateHandler = {
  install() {
    throw new Error('helpdesk template is not ported to SQLite yet')
  },
}
