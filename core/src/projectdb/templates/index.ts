import type { ProjectDatabase } from '../database'
import { inkwave } from './inkwave'
import { inventory } from './inventory'
import { product3d } from './product-3d'
import { ledger } from './ledger'
import { crm } from './crm'
import { projects } from './projects'
import { booking } from './booking'
import { recruiting } from './recruiting'
import { helpdesk } from './helpdesk'

/**
 * A template's database side. Everything runs inside the project's database (a Durable Object in
 * production), synchronously, so a command that reads, decides and writes is one transaction.
 */
export type TemplateHandler = {
  /** Tables, `_lovbase_meta` labels, and seed data. Called once, inside one transaction. */
  install(db: ProjectDatabase, opts: { locale: 'zh' | 'en'; now: Date }): void
  /** The template's whole dataset, for its own UI. */
  read?(db: ProjectDatabase, opts: { readOnly: boolean }): unknown
  /** One validated, idempotent command. Throws `SqlError` with a status for rejections. */
  command?(db: ProjectDatabase, input: unknown): unknown
}

export const TEMPLATE_HANDLERS: Record<string, TemplateHandler> = {
  inkwave,
  inventory,
  'product-3d': product3d,
  ledger,
  crm,
  projects,
  booking,
  recruiting,
  helpdesk,
}
