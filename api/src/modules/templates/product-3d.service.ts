import { Injectable } from '../../di'
import type { Product3dData, Product3dResult } from '@lovbase/core/product-3d'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { ProjectDataService, type CallOptions } from '../projectdb/project-data.service'
import { templateProject } from './template-project'

/**
 * 3D Product Studio. Quotes are computed next to the data (`@lovbase/core/projectdb/templates/product-3d`);
 * submitted prices are never trusted.
 */
@Injectable()
export class Product3dService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly data: ProjectDataService,
  ) {}

  private async project(projectId: string) {
    await this.schema.ready()
    return templateProject(this.pool, projectId, 'product-3d', 'product_3d_not_found')
  }

  async read(projectId: string, opts?: CallOptions): Promise<Product3dData> {
    return this.data.template<Product3dData>(await this.project(projectId), 'product-3d', 'read', opts)
  }

  async command(projectId: string, raw: unknown, opts?: CallOptions): Promise<Product3dResult> {
    return this.data.template<Product3dResult>(await this.project(projectId), 'product-3d', 'command', raw, opts)
  }
}
