import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { templateById, type TemplateId } from '@lovbase/core/templates'
import { NotFound } from '../../common/errors'
import type { AppFile } from '../apps/apps.service'
import { bookingTables } from '@lovbase/core/booking'
import { crmTables } from '@lovbase/core/crm'
import { helpdeskTables } from '@lovbase/core/helpdesk'
import { projectsTables } from '@lovbase/core/projects'
import { recruitingTables } from '@lovbase/core/recruiting'

// Each template's tables, sample data and commands live in `@lovbase/core/projectdb/templates`,
// keyed by the same id, and run inside the project's own database.
type Implementation = {
  demoId: string
  /** Bumped whenever the sample data changes, so an existing demo is rebuilt from the new seed. */
  seedRevision: number
  /** SQL-backed templates only: the tables the preview reads, in the app's own shape. */
  tables?: readonly string[]
}

const implementations: Record<TemplateId, Implementation> = {
  inkwave: { demoId: 'templateinkwavev1', seedRevision: 1 },
  inventory: { demoId: 'templateinventoryv1', seedRevision: 2 },
  'product-3d': { demoId: 'templateproduct3dv1', seedRevision: 2 },
  ledger: { demoId: 'templateledgerv1', seedRevision: 2 },
  crm: { demoId: 'templatecrmv1', seedRevision: 1, tables: crmTables },
  projects: { demoId: 'templateprojectsv1', seedRevision: 1, tables: projectsTables },
  booking: { demoId: 'templatebookingv1', seedRevision: 1, tables: bookingTables },
  recruiting: { demoId: 'templaterecruitingv1', seedRevision: 1, tables: recruitingTables },
  helpdesk: { demoId: 'templatehelpdeskv1', seedRevision: 1, tables: helpdeskTables },
}

// ── A template's source files ──
// Packaged at build time (api/scripts/package-templates.mjs) into the web app's static files as
// `/_templates/<id>.json`, rather than into the code: they run to megabytes. A Worker reads them
// through its assets binding (worker-entry.ts sets that up); a Node process reads the file.
/** `starter` is the blank app every other one begins as (sandbox/template). */
type Packaged = TemplateId | 'starter'
type Source = (id: Packaged) => Promise<AppFile[]>

/** Where packaged files are, from wherever the process was started (app, api, repo root, image). */
const directories = ['dist/client/_templates', 'public/_templates', '../app/public/_templates', 'app/public/_templates']
const fromDisk: Source = async (id) => {
  const dir = process.env.TEMPLATES_DIR ?? directories.find((d) => existsSync(d))
  if (!dir) throw new Error('Packaged templates not found; run api/scripts/package-templates.mjs')
  return JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8')) as AppFile[]
}

let source: Source = fromDisk
const cache = new Map<Packaged, Promise<AppFile[]>>()

/** Replaces where packaged files are read from (a Worker's assets). */
export function setTemplateSource(next: Source) {
  source = next
  cache.clear()
}

function templateFiles(id: Packaged): Promise<AppFile[]> {
  let files = cache.get(id)
  if (!files) {
    files = source(id).catch((err) => { cache.delete(id); throw err })
    cache.set(id, files)
  }
  return files
}

/** The files of a new app: what a container holds before anything is restored into it. */
export const starterFiles = () => templateFiles('starter')

export function templateDefinition(id: TemplateId, version = 1) {
  const metadata = templateById(id)
  if (!metadata || metadata.version !== version) throw new NotFound('Template version not found')
  return { ...metadata, ...implementations[id], files: () => templateFiles(id) }
}
