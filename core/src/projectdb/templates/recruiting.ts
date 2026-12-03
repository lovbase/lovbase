import type { TemplateHandler } from './index'

// Not yet ported from the Postgres implementation (api/src/modules/templates/recruiting-model.ts).
export const recruiting: TemplateHandler = {
  install() {
    throw new Error('recruiting template is not ported to SQLite yet')
  },
}
