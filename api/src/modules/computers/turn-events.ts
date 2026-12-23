import type { UIMessageChunk } from 'ai'
import { z } from 'zod'

// ── What a connected computer reports, and what the chat shows for it ──
// The connector (app/public/connect.mjs) reduces its agent's own output to these few events, so
// another agent only needs another reducer there. Here they become the same UI message chunks a
// cloud turn streams: the transcript, the replay and the step cards cannot tell the two apart.

const id = z.string().min(1).max(200)
const name = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
export const turnEvent = z.discriminatedUnion('t', [
  z.object({ t: z.literal('text'), d: z.string() }),
  z.object({ t: z.literal('think'), d: z.string() }),
  /** The model has begun to write a call; its input can take a while to arrive. */
  z.object({ t: z.literal('calling'), id, name }),
  z.object({ t: z.literal('call'), id, name, input: z.unknown() }),
  z.object({ t: z.literal('result'), id, output: z.unknown(), error: z.boolean().optional() }),
  z.object({ t: z.literal('end'), model: z.string().max(200).optional(), in: z.number().nonnegative().optional(), out: z.number().nonnegative().optional() }),
  z.object({ t: z.literal('fail'), message: z.string().max(4000) }),
])
export type TurnEvent = z.infer<typeof turnEvent>

/** Tools that hand the turn back to the user: nothing the agent says after one is wanted. */
const ENDS_TURN = new Set(['ask_user', 'read_google_sheet', 'prepare_sheet_import'])

export class TurnTranslator {
  private open: { kind: 'text' | 'reasoning'; id: string } | null = null
  private readonly calls = new Map<string, { name: string; started: boolean }>()
  private n = 0
  ended = false

  /** `hidden` names tools that are housekeeping rather than steps of the answer. */
  constructor(private readonly hidden: ReadonlySet<string> = new Set()) {}

  start(): UIMessageChunk[] { return [{ type: 'start' }, { type: 'start-step' }] }

  push(event: TurnEvent): UIMessageChunk[] {
    if (this.ended) return []
    switch (event.t) {
      case 'text': return this.write('text', event.d)
      case 'think': return this.write('reasoning', event.d)
      case 'calling': return this.call(event.id, event.name)
      case 'call': {
        const out = this.call(event.id, event.name)
        const call = this.calls.get(event.id)
        if (!call || call.started) return out
        call.started = true
        return [...out, { type: 'tool-input-available', toolCallId: event.id, toolName: call.name, input: event.input ?? {} }]
      }
      case 'result': {
        const call = this.calls.get(event.id)
        if (!call?.started) return []
        this.calls.delete(event.id)
        if (event.error) return [{ type: 'tool-output-error', toolCallId: event.id, errorText: typeof event.output === 'string' ? event.output : JSON.stringify(event.output) }]
        const out: UIMessageChunk[] = [{ type: 'tool-output-available', toolCallId: event.id, output: event.output }]
        return ENDS_TURN.has(call.name) ? [...out, ...this.finish()] : out
      }
      case 'end': return this.finish({ model: event.model, inTokens: event.in ?? 0, outTokens: event.out ?? 0 })
      case 'fail': return this.fail(event.message)
    }
  }

  finish(metadata: Record<string, unknown> = {}): UIMessageChunk[] {
    if (this.ended) return []
    const out = [...this.close(), ...this.abandon('This step did not finish')]
    this.ended = true
    return [...out, { type: 'finish-step' }, { type: 'finish', finishReason: 'stop', messageMetadata: metadata }]
  }

  fail(errorText: string): UIMessageChunk[] {
    if (this.ended) return []
    const out = [...this.close(), ...this.abandon('This step did not finish')]
    this.ended = true
    return [...out, { type: 'error', errorText }]
  }

  /** The user pressed stop. */
  abort(): UIMessageChunk[] {
    if (this.ended) return []
    const out = [...this.close(), ...this.abandon('Interrupted by the user')]
    this.ended = true
    return [...out, { type: 'abort' }]
  }

  private write(kind: 'text' | 'reasoning', delta: string): UIMessageChunk[] {
    if (!delta) return []
    const out: UIMessageChunk[] = []
    if (this.open?.kind !== kind) {
      out.push(...this.close())
      this.open = { kind, id: `${kind}-${++this.n}` }
      out.push({ type: `${kind}-start`, id: this.open.id })
    }
    out.push({ type: `${kind}-delta`, id: this.open!.id, delta })
    return out
  }

  private close(): UIMessageChunk[] {
    if (!this.open) return []
    const { kind, id: open } = this.open
    this.open = null
    return [{ type: `${kind}-end`, id: open }]
  }

  /** Registers a call the first time it is heard of. */
  private call(callId: string, name: string): UIMessageChunk[] {
    if (this.hidden.has(name) || this.calls.has(callId)) return []
    this.calls.set(callId, { name, started: false })
    return [...this.close(), { type: 'tool-input-start', toolCallId: callId, toolName: name }]
  }

  private abandon(reason: string): UIMessageChunk[] {
    const out: UIMessageChunk[] = []
    for (const [callId, call] of this.calls) {
      if (!call.started) out.push({ type: 'tool-input-available', toolCallId: callId, toolName: call.name, input: {} })
      out.push({ type: 'tool-output-error', toolCallId: callId, errorText: reason })
    }
    this.calls.clear()
    return out
  }
}
