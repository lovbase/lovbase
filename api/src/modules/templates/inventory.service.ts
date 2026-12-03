import type pg from 'pg'
import { Injectable } from '../../di'
import type { InventoryData } from '@lovbase/core/inventory'
import { InjectPool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { ProjectDataService } from '../projectdb/project-data.service'
import { templateProject } from './template-project'

/**
 * Inventory & Purchasing. The rules live with the data (`@lovbase/core/projectdb/templates/inventory`):
 * each command reads, decides and writes inside the project's database as one transaction.
 */
@Injectable()
export class InventoryService {
  constructor(
    @InjectPool() private readonly pool: pg.Pool,
    private readonly schema: SchemaService,
    private readonly data: ProjectDataService,
  ) {}

  private async project(projectId: string) {
    await this.schema.ready()
    return templateProject(this.pool, projectId, 'inventory', 'inventory_not_found')
  }

  async read(projectId: string): Promise<InventoryData> {
    return this.data.template<InventoryData>(await this.project(projectId), 'inventory', 'read')
  }

  async command(projectId: string, raw: unknown): Promise<{ id?: string; count?: number }> {
    return this.data.template(await this.project(projectId), 'inventory', 'command', raw)
  }
}
