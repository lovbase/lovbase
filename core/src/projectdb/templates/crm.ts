import type { TemplateHandler } from './index'

// Not yet ported from the Postgres implementation (api/src/modules/templates/crm-model.ts).
export const crm: TemplateHandler = {
  install() {
    throw new Error('crm template is not ported to SQLite yet')
  },
}
