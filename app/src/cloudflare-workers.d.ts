// The part of `cloudflare:workers` this app uses. The full @cloudflare/workers-types redefines the
// browser's globals (Request, Response, WebSocket), which the rest of the app is typed against.
declare module 'cloudflare:workers' {
  export type WorkflowEvent<T> = { payload: Readonly<T>; timestamp: Date; instanceId: string }
  export type WorkflowStepConfig = {
    retries?: { limit: number; delay: string | number; backoff?: 'constant' | 'linear' | 'exponential' }
    timeout?: string | number
  }
  export type WorkflowStep = { do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T> }
  export abstract class WorkflowEntrypoint<Env = unknown, Params = unknown> {
    protected env: Env
    abstract run(event: WorkflowEvent<Params>, step: WorkflowStep): Promise<unknown>
  }
}
