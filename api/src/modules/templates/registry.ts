import { templateById, type TemplateId } from '@lovbase/core/templates'
import { NotFound } from '../../common/errors'
import inventoryFiles from './inventory-files.json'
import product3dFiles from './product-3d-files.json'
import inkwaveFiles from './inkwave-files.json'
import type { AppFile } from '../apps/apps.service'

// Each template's tables, sample data and commands live in `@lovbase/core/projectdb/templates`,
// keyed by the same id, and run inside the project's own database.
const implementations = {
  inkwave: { demoId: 'templateinkwavev1', files: inkwaveFiles as AppFile[] },
  inventory: { demoId: 'templateinventoryv1', files: inventoryFiles as AppFile[] },
  'product-3d': { demoId: 'templateproduct3dv1', files: product3dFiles as AppFile[] },
}
export function templateDefinition(id: TemplateId, version = 1) {
  const metadata = templateById(id)
  if (!metadata || metadata.version !== version) throw new NotFound('Template version not found')
  return { ...metadata, ...implementations[id] }
}
