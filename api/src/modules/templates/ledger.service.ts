import { Injectable } from '../../di'
import type { LedgerData, LedgerResult } from '@lovbase/core/ledger'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { ProjectDataService, type CallOptions } from '../projectdb/project-data.service'
import { templateProject } from './template-project'

/**
 * Ledger & Budgets. The bookkeeping rules live with the data (`@lovbase/core/projectdb/templates/ledger`):
 * each command validates, plans its postings and writes them inside the project's database as one
 * transaction, and the database's own triggers keep entries append-only.
 */
@Injectable()
export class LedgerService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly data: ProjectDataService,
  ) {}

  private async project(projectId: string) {
    await this.schema.ready()
    return templateProject(this.pool, projectId, 'ledger', 'ledger_not_found')
  }

  async read(projectId: string, opts?: CallOptions): Promise<LedgerData> {
    return this.data.template<LedgerData>(await this.project(projectId), 'ledger', 'read', opts)
  }

  async command(projectId: string, raw: unknown, opts?: CallOptions): Promise<LedgerResult> {
    return this.data.template<LedgerResult>(await this.project(projectId), 'ledger', 'command', raw, opts)
  }
}
