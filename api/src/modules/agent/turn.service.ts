import { Injectable, type OnApplicationShutdown } from '../../di'
import { Logger } from '../../common/logger'
import { createUIMessageStream, JsonToSseTransformStream, readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai'
import type { LlmConfig } from '../llm/llm.service'
import type { Project } from '../projects/project.types'
import type { App } from '../apps/apps.service'
import { ConversationService } from '../projects/conversation.service'
import { RunStreamService } from '../projects/run-stream.service'
import type { Pricer } from '../billing/rates.service'
import { AgentService } from './agent.service'
import { ModelMeterService } from '../billing/model-meter.service'
import { isOutOfCredits } from '../credits/credits.service'

/**
 * A turn as a job the server runs, rather than as the body of one HTTP response.
 *
 * The turn used to live inside the request handler: the model loop was consumed by the response
 * stream, the assistant message was written to the transcript in the response's finish callback,
 * and the run row was closed there too. So whatever happened to the response happened to the
 * turn — a proxy dropping a quiet connection, a browser reloading, a deploy replacing the process
 * — and the answer to "where did the last ten minutes go" was that nothing had ever written them
 * down. The coding agent, detached in its container, finished the app anyway; the transcript had
 * a question with no answer under it.
 *
 * Here the loop is driven by the service. What it produces goes three ways as it happens: into
 * memory, so any number of readers can attach and read from the beginning; into the transcript,
 * saved every second, so a process that dies mid-turn leaves the steps it took; and into the run
 * recording, for a reader arriving after this process is gone. A response is just a reader.
 */

/** How often the transcript is rewritten while a turn runs. Finer than this is a write per token. */
const SAVE_EVERY_MS = 1000
/** How often a live run says it is alive. `ConversationService` writes off a run quiet for longer. */
const TOUCH_EVERY_MS = 10_000
/** A finished turn stays attachable from memory this long; after that the recording serves it. */
const KEEP_FINISHED_MS = 60_000
/** How long a shutdown waits for turns in flight before letting the process go. */
const DRAIN_MS = 20 * 60_000

export type TurnInput = {
  runId: string
  project: Project
  app: App
  userId: string
  cfg: LlmConfig
  /** The transcript as stored, the new question included. */
  stored: UIMessage[]
  /** The same, with attachment bytes back in place for the model. */
  forModel: UIMessage[]
  pricer: Pricer
  byok: boolean
}

/** A turn whose model loop runs somewhere else: on the user's own computer. */
export type RemoteTurnInput = Pick<TurnInput, 'runId' | 'project' | 'app' | 'userId' | 'stored'> & {
  /** The loop's output. Called once the app's container is ready for its tools. */
  open: (signal: AbortSignal) => ReadableStream<UIMessageChunk>
}

export type LiveTurn = {
  runId: string
  projectId: string
  chunks: string[]
  listeners: Set<(chunk: string | null) => void>
  ended: boolean
  error: unknown | null
  touched: boolean
  outOfCredits?: boolean
  chatSaved?: boolean
  abort: AbortController
  done: Promise<void>
}

const enc = new TextEncoder()

@Injectable()
export class TurnService implements OnApplicationShutdown {
  private readonly log = new Logger('turn')
  private readonly live = new Map<string, LiveTurn>()
  /** Set once the process has been told to stop: no new turns, the ones running are waited for. */
  draining = false

  constructor(
    private readonly agent: AgentService,
    private readonly conversation: ConversationService,
    private readonly runStream: RunStreamService,
    private readonly meter: ModelMeterService,
  ) {}

  /** Start the turn. Returns as soon as the model has been called; the work goes on without the caller. */
  async start(input: TurnInput | RemoteTurnInput): Promise<LiveTurn> {
    const { runId, project, app, userId, stored } = input
    const startedAt = Date.now()
    const abort = new AbortController()
    let toolCredits = 0
    const live: LiveTurn = { runId, projectId: project.id, chunks: [], listeners: new Set(), ended: false, error: null, touched: false, abort, done: Promise.resolve() }
    this.live.set(runId, live)

    // The container starts coming up now, under the model's first tokens — see `AgentService.prepare`.
    const ensureSource = this.agent.prepare(project, app.id)
    const stream = 'open' in input ? null : await this.agent.stream(project, input.cfg, input.forModel, app.id, app.name, userId,
      (p) => { void this.conversation.saveProgress(project.id, p) },
      (credits) => { toolCredits += credits },
      () => { live.touched = true },
      ensureSource, abort.signal, runId)
    // A computer's tool calls arrive as requests of their own, and should find the app's source there.
    if (!stream) await ensureSource()

    // Every save of the transcript goes through one chain, so a slower partial save can never
    // land on top of the final one.
    let saves = Promise.resolve()
    let finalSaved = false
    const save = (messages: UIMessage[]) => {
      saves = saves.then(() => this.conversation.saveChat(project.id, messages.slice(-200)))
        .catch((err) => this.log.error(`save failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`))
      return saves
    }

    let finished = false
    let receiptPromise: Promise<Record<string, unknown>> | undefined
    const receipt = () => receiptPromise ??= 'open' in input
      ? Promise.resolve({ runId, credits: 0, ms: Date.now() - startedAt, at: Date.now(), computer: true })
      : this.meter.summarizeRun(runId, userId).catch(error => {
        this.log.warn(`Usage summary unavailable for ${runId}: ${error instanceof Error ? error.message : String(error)}`)
        return { runId, usageSummaryUnavailable: true }
      })
    const finish = async (all?: UIMessage[]) => {
      if (finished) return
      finished = true
      finalSaved = true
      await saves
      try {
        if (all) await this.conversation.saveChat(project.id, all.slice(-200))
        else await this.conversation.sealChat(project.id, 'This step did not finish')
        live.chatSaved = true
      } catch (error) {
        live.chatSaved = false
        live.error ??= error
        throw error
      }
    }

    const onFinish = async ({ messages: all }: { messages: UIMessage[] }) => {
      const usage = await receipt()
      const last = all.at(-1)
      await finish(last?.role === 'assistant' ? [
        ...all.slice(0, -1), { ...last, metadata: { ...(last.metadata as object), ...usage } },
      ] : all)
    }
    const onError = (e: unknown) => {
      live.error ??= e
      live.outOfCredits ||= isOutOfCredits(e)
      return live.outOfCredits ? 'out_of_credits' : e instanceof Error ? e.message : String(e)
    }

    const ui = ('open' in input ? createUIMessageStream({
      originalMessages: stored,
      generateId: () => crypto.randomUUID(),
      execute: ({ writer }) => writer.merge(input.open(abort.signal)),
      onFinish, onError,
    }) : stream!.toUIMessageStream({
      originalMessages: stored,
      generateMessageId: () => crypto.randomUUID(),
      /**
       * What this turn cost, attached to the answer itself.
       *
       * Credits are metered rather than fixed, so "how much did that one cost me" was a question
       * the product could only answer the next day on the account page — and how long it took
       * was a thing only the tool steps reported, never the turn. Both ride along with the
       * message and are saved with it, so they are still there after a reload.
       */
      messageMetadata: ({ part }) => {
        if (part.type !== 'finish') return undefined
        const usage = { inTokens: part.totalUsage?.inputTokens ?? 0, outTokens: part.totalUsage?.outputTokens ?? 0 }
        return {
          credits: toolCredits,
          ms: Date.now() - startedAt,
          byok: input.byok, tier: input.pricer.tier, model: input.cfg.model,
          inTokens: usage.inTokens, outTokens: usage.outTokens,
          // When, as well as how long: a transcript read back the next morning has no other way
          // to place a turn in the day, and duration alone says nothing about when it happened.
          at: Date.now(),
        }
      },
      onFinish, onError,
    }) as ReadableStream<UIMessageChunk>).pipeThrough(new TransformStream({
      async transform(chunk, controller) {
        if (chunk.type === 'error') {
          live.error ??= new Error(chunk.errorText)
          live.outOfCredits ||= isOutOfCredits(chunk.errorText)
        }
        if (chunk.type === 'finish') {
          controller.enqueue({ ...chunk, messageMetadata: { ...(chunk.messageMetadata as object), ...await receipt() } })
        } else controller.enqueue(chunk)
      },
    }))

    // Three readers of one stream: the transcript, the recording, and whoever is attached now.
    const [forSave, forWire] = ui.tee()
    const [forRecord, forReaders] = forWire.pipeThrough(new JsonToSseTransformStream()).tee()
    void this.persist(forSave, stored, save, () => finalSaved)
    const recording = this.runStream.capture(runId, forRecord)

    const touch = setInterval(() => { void this.conversation.touchRun(runId) }, TOUCH_EVERY_MS)
    live.done = (async () => {
      try {
        const reader = forReaders.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          live.chunks.push(value)
          for (const l of live.listeners) l(value)
        }
      } catch (err) {
        live.error = err
        live.outOfCredits ||= isOutOfCredits(err)
        this.log.error(`turn ${runId} broke off: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        // The stream ending without `onFinish` — a thrown error, a process on its way down — must
        // still leave a closed run and a transcript that says the last step did not complete.
        await finish().catch(() => { /* logged by the saver */ })
        // onFinish runs inside the producer: waiting for recording there would deadlock.
        // Here the producer has ended, so flush the tail and end marker before closing the run.
        await recording
        await this.conversation.endRun(project.id).catch(() => { /* nothing to close */ })
        clearInterval(touch)
        live.ended = true
        for (const l of live.listeners) l(null)
        live.listeners.clear()
        setTimeout(() => { if (this.live.get(runId) === live) this.live.delete(runId) }, KEEP_FINISHED_MS).unref?.()
      }
    })()
    return live
  }

  /**
   * The transcript, rewritten as the turn goes.
   *
   * `readUIMessageStream` hands back the assistant message as it stands after every chunk; one
   * write a second is plenty for a page that reloads into it, and nothing compared with the tokens
   * arriving. Stops the moment the final save has happened — a partial that arrived late must not
   * be written over the whole.
   */
  private async persist(stream: ReadableStream<any>, stored: UIMessage[], save: (m: UIMessage[]) => Promise<void>, isFinal: () => boolean) {
    let last = 0
    try {
      for await (const message of readUIMessageStream({ stream })) {
        // Drain the SDK stream even after the final save. Breaking cancels its output
        // while its detached producer is still enqueueing/closing the controller.
        if (isFinal()) continue
        const now = Date.now()
        if (now - last < SAVE_EVERY_MS) continue
        last = now
        void save([...stored, message as UIMessage])
      }
    } catch (err) {
      this.log.error(`persist failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * The turn from its beginning, then the rest as it arrives. Null when this process is not
   * running it — the run recording (RunStream, or memory locally) is the fallback for that.
   */
  attach(runId: string): ReadableStream<Uint8Array> | null {
    const live = this.live.get(runId)
    if (!live) return null
    let listener: ((chunk: string | null) => void) | null = null
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of live.chunks) controller.enqueue(enc.encode(c))
        if (live.ended) return controller.close()
        listener = (c) => {
          try { if (c === null) controller.close(); else controller.enqueue(enc.encode(c)) } catch { /* reader gone */ }
        }
        live.listeners.add(listener)
      },
      cancel() {
        if (listener) live.listeners.delete(listener)
      },
    })
  }

  /** Stop the model loop of the project's running turn, if this process holds it. */
  abort(projectId: string): boolean {
    for (const live of this.live.values()) {
      if (live.projectId !== projectId || live.ended) continue
      live.abort.abort()
      return true
    }
    return false
  }

  /**
   * A deploy replaces the process; the turns it is running are not the deploy's to throw away.
   * New turns are refused from here on, and the ones in flight are waited for — for as long as a
   * build is allowed to take. The platform's draining window has to be at least this long for
   * the wait to mean anything.
   */
  async onApplicationShutdown() {
    this.draining = true
    const running = [...this.live.values()].filter((l) => !l.ended)
    if (running.length === 0) { this.runStream.close(); return }
    this.log.warn(`shutting down with ${running.length} turn(s) running; waiting for them`)
    await Promise.race([
      Promise.allSettled(running.map((l) => l.done)),
      new Promise((r) => setTimeout(r, DRAIN_MS)),
    ])
    this.runStream.close()
  }
}
