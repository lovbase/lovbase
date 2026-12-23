import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers'
import server, { api, type Env } from './server'

// ── The Worker's entry ──
// What wrangler.jsonc deploys: the server (server.ts), and the class Cloudflare Workflows runs jobs
// with. Apart from server.ts because `cloudflare:workers` only exists in a Worker, and the dev server
// loads that file in Node.

/**
 * One job (an agent turn, a publish, an import): one instance, started the moment it is asked for.
 *
 * Jobs used to run inside the Queue consumer. Queues adds consumers only between batches, never
 * while one is being processed, so a turn that ran for minutes could hold up everyone behind it.
 *
 * It is a single step on purpose. A step that is run again starts from its beginning, and a turn must
 * never be replayed: the job row decides that (WorkerRuntimeService.runJob), so a second attempt
 * either picks up a job nobody had claimed or marks a claimed one as interrupted. The retries are for
 * the first case, a database that cannot be reached; they span about half an hour.
 */
export class JobRun extends WorkflowEntrypoint<Env, { jobId: string }> {
  async run(event: WorkflowEvent<{ jobId: string }>, step: WorkflowStep) {
    await step.do('run job', { retries: { limit: 10, delay: '2 seconds', backoff: 'exponential' }, timeout: '30 minutes' }, async () => {
      await (await api(this.env)).runJob(event.payload.jobId)
    })
  }
}

export default server
