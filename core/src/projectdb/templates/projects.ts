import type { TemplateHandler } from './index'

// Not yet ported from the Postgres implementation (api/src/modules/templates/projects-model.ts).
export const projects: TemplateHandler = {
  install() {
    throw new Error('projects template is not ported to SQLite yet')
  },
}
