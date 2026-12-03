import type { TemplateHandler } from './index'

// Not yet ported from the Postgres implementation (api/src/modules/templates/ledger-model.ts).
export const ledger: TemplateHandler = {
  install() {
    throw new Error('ledger template is not ported to SQLite yet')
  },
}
