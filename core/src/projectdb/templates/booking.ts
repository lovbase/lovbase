import type { TemplateHandler } from './index'

// Not yet ported from the Postgres implementation (api/src/modules/templates/booking-model.ts).
export const booking: TemplateHandler = {
  install() {
    throw new Error('booking template is not ported to SQLite yet')
  },
}
