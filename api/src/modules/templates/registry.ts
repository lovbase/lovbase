import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { templateById, type TemplateId } from '@lovbase/core/templates'
import { NotFound } from '../../common/errors'
import type { AppFile } from '../apps/apps.service'

// Each template's tables, sample data and commands live in `@lovbase/core/projectdb/templates`,
// keyed by the same id, and run inside the project's own database.
const implementations: Record<TemplateId, { demoId: string }> = {
  inkwave: { demoId: 'templateinkwavev1' },
  inventory: { demoId: 'templateinventoryv1' },
  'product-3d': { demoId: 'templateproduct3dv1' },
}

// ── A template's source files ──
// Packaged at build time (api/scripts/package-templates.mjs) into the web app's static files as
// `/_templates/<id>.json`, rather than into the code: they run to megabytes. A Worker reads them
// through its assets binding (worker-entry.ts sets that up); a Node process reads the file.
type Source = (id: TemplateId) => Promise<AppFile[]>

/** Where packaged files are, from wherever the process was started (app, api, repo root, image). */
const directories = ['dist/client/_templates', 'public/_templates', '../app/public/_templates', 'app/public/_templates']
const fromDisk: Source = async (id) => {
  const dir = process.env.TEMPLATES_DIR ?? directories.find((d) => existsSync(d))
  if (!dir) throw new Error('Packaged templates not found; run api/scripts/package-templates.mjs')
  return JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8')) as AppFile[]
}

let source: Source = fromDisk
const cache = new Map<TemplateId, Promise<AppFile[]>>()

/** Replaces where packaged files are read from (a Worker's assets). */
export function setTemplateSource(next: Source) {
  source = next
  cache.clear()
}

function templateFiles(id: TemplateId): Promise<AppFile[]> {
  let files = cache.get(id)
  if (!files) {
    files = source(id).catch((err) => { cache.delete(id); throw err })
    cache.set(id, files)
  }
  return files
}

export function templateDefinition(id: TemplateId, version = 1) {
  const metadata = templateById(id)
  if (!metadata || metadata.version !== version) throw new NotFound('Template version not found')
  return { ...metadata, ...implementations[id], files: () => templateFiles(id) }
}
