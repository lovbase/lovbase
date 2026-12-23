import { openSettings } from './SettingsDialog'
import { UpgradeButton } from './UpgradeButton'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useChat } from '@ai-sdk/react'
import { DefaultChatTransport, isStaticToolUIPart, isToolUIPart, type FileUIPart, type ToolUIPart, type UIMessage } from 'ai'
import { useServerFn } from '@tanstack/react-start'
import { useRouter } from '@tanstack/react-router'
import { looksLikeCode } from '@lovbase/core/prose'
import { appFiles, chatCreditBalance, chatState, composerActivity, stopTurn, truncateChat, undoSchemaChange, type getProjectState } from '../functions'
import type { JobState } from '@lovbase/api'
import { useDialogs } from './Dialogs'
import { Button } from './ui/button'
import { usd } from '@lovbase/core/billing'
import { ChatSuggestions } from './ChatSuggestions'
import type { Pane } from './Workspace'
import { useT } from '../lib/i18n'
import { Composer, useComposerHint, useTier } from './Composer'
import { track } from '../lib/posthog'
import { chosenComputer, computerErrorKind } from '../lib/computer-choice'
import { AppWindow, Database, FileCode, FileDiff, FilePen, FolderTree, Lightbulb, PencilRuler, Sparkles, Table2, Undo2, Wand2, ArrowUpRight, Check, ChevronDown, ChevronRight, ChevronsDownUp, CircleAlert, CircleCheck, CircleX, Copy, Pencil, RefreshCw, Search, Terminal, X } from 'lucide-react'
import { Conversation, ConversationContent, ConversationScrollButton } from './ai-elements/conversation'
import { Message, MessageContent, MessageResponse } from './ai-elements/message'
import { Attachment, AttachmentPreview, Attachments } from './ai-elements/attachments'
import { LOGO_COLORS, logoCells } from './Logo'
import { useSse } from '../lib/sse'
import { activeJob, chatErrorKind, jobStatusLabel, recoveryMessage } from '../lib/chat-recovery'
import { Card, CardContent } from './ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { mergeSteps, sketchOf, type AppSketch, type FileStep } from '../lib/sketch'
import { changedFiles, diffOf, editsOf, isFailed, statementOf, tally, targetOf, type DiffLine, type Tally } from '../lib/chat-turn'
import { Spinner } from './ui/spinner'

type State = Awaited<ReturnType<typeof getProjectState>>

type T = ReturnType<typeof useT>

/** The label a tool step wears; resolved at render time so it follows the locale. */
const toolLabel = (t: T, type: string): string => {
  switch (type) {
    case 'tool-get_schema': return t('chat.tool.getSchema', 'Read schema')
    case 'tool-query': return t('chat.tool.query', 'Run SQL')
    case 'tool-propose_schema': return t('chat.tool.proposeSchema', 'Change schema')
    case 'tool-load_skill': return t('chat.tool.loadSkill', 'Load skill')
    case 'tool-list_app_files': return t('chat.tool.listAppFiles', 'List app files')
    case 'tool-read_app_files': return t('chat.tool.readAppFiles', 'Read app files')
    case 'tool-search_app_files': return t('chat.tool.searchAppFiles', 'Search app files')
    case 'tool-edit_app_files': return t('chat.tool.editAppFiles', 'Edit app files')
    case 'tool-read_app_file': return t('chat.tool.readAppFile', 'Read app file')
    case 'tool-fetch_reference': return t('chat.tool.fetchReference', 'Fetch external reference')
    case 'tool-read_reference': return t('chat.tool.readReference', 'Read reference file')
    case 'tool-copy_reference_files': return t('chat.tool.copyReference', 'Copy reference files')
    case 'tool-write_app_file': case 'tool-edit_app_file': return t('chat.tool.editAppFile', 'Edit app file')
    case 'tool-run_app_command': return t('chat.tool.runAppCommand', 'Run command')
    case 'tool-check_app_preview': return t('chat.tool.checkAppPreview', 'Check the preview')
    case 'tool-edit_app': return t('chat.tool.editApp', 'Generate interface')
    case 'tool-ask_user': return t('chat.tool.askUser', 'Ask a question')
    case 'tool-sketch_app': return t('chat.tool.sketchApp', 'Sketch the interface')
  }
  return type
}

export function AgentsTab({ state, appId, initialPrompt, initialFiles, onPreview, onAppChanged, onFocus, onBuilding, onWorking, onSketch }: {
  state: State; appId: string; initialPrompt?: string; initialFiles?: FileUIPart[]; onPreview?: (url: string) => void; onAppChanged?: () => void
  onFocus?: (pane: Pane, file?: string) => void
  /** The preview pane shows its own build state; it cannot know a turn started without being told. */
  onBuilding?: (building: boolean) => void
  /** A turn is under way, live or resumed after a reload: the preview shows it is coming. */
  onWorking?: (working: boolean) => void
  /** The app as the agent has sketched it, for the preview to show until the app itself works. */
  onSketch?: (sketch: AppSketch | null) => void
}) {
  const t = useT()
  const projectId = state.project.id
  const router = useRouter()
  const undo = useServerFn(undoSchemaChange)
  const dialogs = useDialogs()
  const filesFn = useServerFn(appFiles)
  const listFiles = () => filesFn({ data: { projectId, appId } }).then((r) => r.files.map((f) => f.path))
  // Restore points already gone back to on this page, so their cards stop offering it.
  const [undone, setUndone] = useState<string[]>([])
  const [undoing, setUndoing] = useState(false)
  const appRef = useRef(appId); appRef.current = appId
  // The tier the user picked. Kept in a ref as well, because the transport body is built lazily
  // and would otherwise close over whatever the value was when the chat was created.
  // Render the default on both sides, then correct from localStorage after mount — the server
  // cannot see storage, and seeding state from it directly made every SSR pass disagree with
  // hydration. Same shape as the locale in lib/i18n.
  const [tier, pickTier] = useTier(state.tiers)
  const tierRef = useRef(tier); tierRef.current = tier
  const hint = useComposerHint()
  const readChat = useServerFn(chatState)
  const refreshAfterError = useRef<() => void>(() => {})
  const requestResult = useRef<((accepted: boolean) => void) | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkFailed, setCheckFailed] = useState(false)
  const [transport] = useState(() => new DefaultChatTransport({
    api: `/api/chat/${projectId}`,
    body: () => {
      const computerId = chosenComputer()
      return { appId: appRef.current, tier: tierRef.current, ...(computerId ? { computerId } : {}) }
    },
    fetch: async (input, init) => {
      // Bind the receipt to this POST. A later reconnect or an older aborted stream must
      // not resolve a different submission's receipt.
      const settle = init?.method === 'POST' ? requestResult.current : null
      if (settle) requestResult.current = null
      try {
        const response = await fetch(input, init)
        settle?.(response.ok)
        return response
      } catch (error) {
        settle?.(false)
        throw error
      }
    },
    // The chat *is* the project, so the default `/api/chat/<id>/<id>/stream` would name it twice.
    prepareReconnectToStreamRequest: () => ({ api: `/api/chat/${projectId}/stream` }),
  }))

  const { messages, setMessages, sendMessage, regenerate, status, stop, error } = useChat({
    id: projectId,
    messages: state.chat as UIMessage[],
    transport,
    // Rejoin the active turn; missing run recordings fall back to transcript polling below.
    resume: !!(state as any).running,
    /**
     * Render at most every 40ms, not on every chunk.
     *
     * This is what makes resuming possible. A live stream arrives a token at a time with the
     * network's gaps between them; a resumed one arrives as the whole recorded turn at once, and
     * the hook re-rendered on every chunk of it — hundreds of nested store updates in one tick,
     * which React stops with "Maximum update depth exceeded". That was the loop that kept resume
     * switched off. Throttled, a replay is a burst of a few frames, and a live turn reads exactly
     * as before.
     */
    throttle: 40,
    onFinish: () => router.invalidate(),
    /**
     * The whole error, not the sentence the UI shows.
     *
     * A turn failing renders one line of `err.message`, which for a React fault is a code and a
     * link. The object underneath carries the stack, and with source maps on the build that stack
     * names real files — so reproducing once with devtools open is now enough to find a fault that
     * reading the code three times was not.
     */
    onError: (err) => {
      console.error('[lovbase] turn failed', err)
      refreshAfterError.current()
    },
  })

  const sendAccepted = async (text: string, files?: FileUIPart[]) => {
    let settle!: (accepted: boolean) => void
    const accepted = new Promise<boolean>(resolve => { settle = resolve; requestResult.current = resolve })
    // The SDK may report a pre-fetch error via onError and resolve instead of rejecting.
    void sendMessage({ text, files }).then(() => settle(false), () => settle(false))
    if (!await accepted) throw new Error('Message was not accepted')
  }

  const fired = useRef(false)
  useEffect(() => {
    if (!initialPrompt || fired.current) return
    fired.current = true
    const files = initialFiles ?? []
    sendMessage(files.length ? { text: initialPrompt, files } : { text: initialPrompt })
  }, [initialPrompt])

  /** Back to just before a schema change. Point-in-time: rows written since then go back too. */
  async function doUndo(bookmark: string) {
    const ok = await dialogs.confirm({
      title: t('chat.undo.title', 'Undo this schema change?'),
      description: t('chat.undo.desc', 'The database goes back to how it was just before this change. Any rows added or edited since then are rolled back too.'),
      confirmLabel: t('chat.undo.confirm', 'Undo change'),
      destructive: true,
    })
    if (!ok) return
    setUndoing(true)
    try {
      await undo({ data: { projectId, bookmark } })
      setUndone((u) => [...u, bookmark])
    } catch (e) {
      await dialogs.alert({ title: t('chat.undo.failed', 'Could not undo the change'), description: e instanceof Error ? e.message : String(e) })
    } finally {
      setUndoing(false)
      void router.invalidate()
    }
  }

  const streaming = status === 'submitted' || status === 'streaming'
  // When the current turn started, for the clock under it. Set on the transition into streaming,
  // not on every render, or the number would restart with each chunk that arrives.
  const [turnStartedAt, setTurnStartedAt] = useState(0)
  useEffect(() => { if (streaming) setTurnStartedAt(Date.now()) }, [streaming])

  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const truncate = useServerFn(truncateChat)
  const abortTurn = useServerFn(stopTurn)
  const reportComposerActivity = useServerFn(composerActivity)
  const activityTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draftChanged = () => {
    if (activityTimer.current) clearTimeout(activityTimer.current)
    activityTimer.current = setTimeout(() => {
      void reportComposerActivity({ data: { projectId, appId: appRef.current } }).catch(() => {})
    }, 3_000)
  }
  useEffect(() => () => { if (activityTimer.current) clearTimeout(activityTimer.current) }, [])
  /**
   * Redirect a turn that is already running, rather than waiting it out.
   *
   * Typing mid-turn used to queue: the correction was held until the agent finished doing the
   * thing being corrected, which is the least useful moment to deliver it. A build takes minutes,
   * and watching one go the wrong way with the fix already typed is the worst seat in the product.
   *
   * There is no way to inject a message into a stream in flight, so this stops and starts again
   * with everything that happened still in the transcript — the agent reads its own partial work
   * and the new instruction together, and continues rather than restarts.
   *
   * The open tool call has to be closed first. A transcript whose last call never returned is not
   * something a model can be asked to continue from, and "interrupted" is also the truth: the step
   * did not fail and did not finish, and saying so is what makes the next decision a good one.
   */
  const steer = async (text: string, files?: FileUIPart[]) => {
    stop()
    await abortTurn({ data: { projectId, appId } })
    // The cast is the spread: rebuilding a part widens it out of the union it belongs to, and the
    // shape is unchanged — only `state` moves, to a value that union already allows.
    setMessages((cur) => cur.map((m, i) => (i !== cur.length - 1 || m.role !== 'assistant' ? m : ({
      ...m,
      parts: m.parts.map((p) => (isStaticToolUIPart(p) && p.state !== 'output-available' && p.state !== 'output-error'
        ? { ...p, state: 'output-error', errorText: t('chat.interrupted', 'Interrupted by the user') }
        : p)),
    } as UIMessage))))
    track('message_steered')
    await sendAccepted(text, files)
  }
  // Resume after a refresh: the server saves the transcript after every step and the project SSE
  // stream sends a fresh durable snapshot whenever that transcript or job state changes.
  const [resuming, setResuming] = useState(() => !!(state as any).running || hasOpenRun(state.chat as UIMessage[]))
  const [jobState, setJobState] = useState<JobState | null>(() => (state as any).job ?? null)
  useEffect(() => { setJobState((state as any).job ?? null) }, [(state as any).job])
  const recovery = jobState?.recovery?.terminationReason === 'out_of_credits' ? jobState.recovery : undefined
  const settling = !!jobState && (jobState.status === 'finalizing' || !!recovery && activeJob(jobState))
  const creditNotice = !!recovery || !!error && outOfCredits(error)
  // Credits left, but free accounts together have used this month's free budget.
  const freeBudget = !!error && /free_budget/.test(error.message)
  refreshAfterError.current = () => {
    setResuming(false)
    setChecking(true)
    setCheckFailed(false)
    void readChat({ data: { projectId } }).then(r => {
      // A rejected submit is not in the server transcript. Replace even a shorter transcript.
      setMessages(r.chat as UIMessage[])
      setJobState(r.job)
      setResuming(r.running)
      setChecking(false)
    }).catch(() => { setChecking(false); setCheckFailed(true) })
  }
  const [progress, setProgress] = useState<{ text: string; steps: { tool: string; done: boolean }[] } | null>((state as any).progress ?? null)
  const [runStartedAt, setRunStartedAt] = useState<number | null>((state as any).startedAt ?? null)
  useSse({
    url: `/api/events?scope=project&projectId=${encodeURIComponent(projectId)}`,
    onSnapshot: (r) => {
      const next = Array.isArray(r.chat) ? r.chat as UIMessage[] : null
      if (next) setMessages((cur) => (next.length >= cur.length ? next : cur))
      setProgress(r.progress ?? null)
      setRunStartedAt(r.startedAt ?? null)
      setJobState(r.job ?? null)
      if (typeof r.running === 'boolean') {
        setChecking(false)
        setCheckFailed(false)
        setResuming(r.running)
        if (!r.running && (!next || !hasOpenRun(next))) router.invalidate()
      }
    },
  })
  // Side effects of app tools: preview URL from edit_app, hot reload after write_app_file.
  // Tool calls already in the saved transcript are marked as seen before the first pass: replaying
  // them would push a preview URL from an old container, which no longer resolves.
  const seen = useRef<Set<string>>(
    new Set((state.chat as UIMessage[] | undefined)?.flatMap((m) =>
      m.parts.filter(isStaticToolUIPart).map((p) => p.toolCallId)) ?? []),
  )
  useEffect(() => {
    for (const m of messages) for (const p of m.parts) {
      if (!isStaticToolUIPart(p) || p.state !== 'output-available' || seen.current.has(p.toolCallId)) continue
      seen.current.add(p.toolCallId)
      const out = p.output as any
      if (p.type === 'tool-edit_app' && out?.previewUrl) { track('ui_generated', { seconds: Math.round((out.duration ?? 0) / 1000) }); onPreview?.(out.previewUrl) }
      if (p.type === 'tool-query' && out?.kind === 'ddl') track('schema_applied', { statements: 1 })
      if (p.type === 'tool-write_app_file' && out?.ok) onAppChanged?.()
    }
  }, [messages])
  // Messages that were already in the transcript when the page opened are simply there; only the
  // ones that arrive afterwards rise into place. A saved transcript of fifty turns fading in on
  // every open would be an animation of the page, not of anything happening.
  const settled = useRef(messages.length)
  const last = messages[messages.length - 1]
  // The reply still being written: streamed now, or a saved one whose last call never returned and
  // whose run carries on after a reload. A finished reply that merely happens to be last while a
  // new turn starts up is not it — that one keeps its folded shape.
  const lastLive = last?.role === 'assistant' && (streaming || resuming && hasOpenRun(messages))
  // What the live line says. Until the run has a container it is queued or waiting, not thinking,
  // and that used to be a second line above the composer contradicting the first.
  const waitingForRun = !!jobState && jobState.operation !== 'publish' && ['queued', 'waiting_capacity', 'starting', 'cancelling'].includes(jobState.status)
  const liveStatus = (m?: UIMessage) => (waitingForRun ? jobStatusLabel(t, jobState!) : statusFor(t, m))
  // Finished turns fold to one line; these are the ones opened again.
  const [openWork, setOpenWork] = useState<Record<string, boolean>>({})
  // A Boris build is the one tool slow enough to deserve its own live panel.
  //
  // The assistant's message is only saved once the turn ends, so a page that reloads mid-build has
  // no part to read this from and used to conclude nothing was happening: the panel vanished, and
  // with it `onBuilding`, so the preview went back to saying it was asleep — during the longest
  // operation in the product. The run row is the other witness, and it is still being written.
  const buildResuming = resuming && !!progress?.steps.some((st) => st.tool === 'edit_app' && !st.done)
  const buildRunning = buildResuming
    || !!last?.parts.some((p) => isStaticToolUIPart(p) && p.type === 'tool-edit_app' && p.state !== 'output-available' && p.state !== 'output-error')
  useEffect(() => { if (buildRunning) onFocus?.('preview') }, [buildRunning])
  useEffect(() => { onBuilding?.(buildRunning) }, [buildRunning])
  useEffect(() => { onWorking?.(streaming || resuming) }, [streaming, resuming])

  // Only a sketch this page saw being worked on: one in a transcript opened later is of an app
  // that has long been there. It outlives its turn, so the preview can hold it until the app loads.
  const [buildSteps, setBuildSteps] = useState<FileStep[]>([])
  const onSteps = (steps: FileStep[], typing?: string) => setBuildSteps((seen) => mergeSteps(seen, steps, typing))
  // One reply's build says nothing about the next one's pages.
  useEffect(() => setBuildSteps([]), [last?.id])
  const watched = useRef('')
  const sketch = useMemo(() => {
    const next = sketchOf(last, lastLive, buildSteps)
    if (next && lastLive) watched.current = next.id
    return next && next.id === watched.current ? next : null
  }, [last, lastLive, buildSteps])
  // The message is a new object on every token; its sketch is not a new sketch.
  const sketchKey = sketch ? JSON.stringify(sketch) : ''
  useEffect(() => { onSketch?.(sketch) }, [sketchKey])
  useEffect(() => { if (sketch) onFocus?.('preview') }, [sketch?.id])


  return (
    <div className="h-full flex flex-col">
      <Conversation className="flex-1 min-h-0" initial={messages.length > 0 ? 'smooth' : false}>
        {/* The gap is as tall as the action bar under one's own message (see MessageActions), so the
            bar fits in it without covering the text above or the reply below. */}
        <ConversationContent className="w-full px-4 py-5 gap-6 min-h-full justify-start">
          {messages.length === 0 && !streaming ? (
            <ChatSuggestions kind={state.teamKind} />
          ) : null}
          {/* `gap-1` overrides the `gap-2` `Message` ships with. That gap falls between the name
              and what it introduces, and with a margin of the header's own on top of it, it read
              as a band of nothing under every turn. Spacing belongs to whoever can see all the
              children, which is why the header no longer carries any of its own. */}
          {messages.map((m, mi) => {
            const isLast = mi === messages.length - 1
            return (
              <Message key={m.id} from={m.role} className={`group/msg relative gap-1 ${m.role === 'user' ? 'max-w-[88%]' : 'max-w-full'} ${mi >= settled.current ? 'lb-rise' : ''}`}>
                {m.role === 'user' ? (
                  <>
                    {groupParts(m.parts).length > 0 && (
                      <MessageContent className="gap-2 leading-relaxed group-[.is-user]:rounded-[1.25rem] group-[.is-user]:bg-panel group-[.is-user]:px-4 group-[.is-user]:py-2 dark:group-[.is-user]:bg-panel-2">
                        {groupParts(m.parts).map((g, i) => g.kind === 'text'
                          ? <div key={i} className="whitespace-pre-wrap">{withChips(g.text)}</div>
                          : g.kind === 'file'
                            ? (
                              <Attachments key={i} variant="inline">
                                <Attachment data={{ ...g.part, id: `${m.id}-${i}` }}><AttachmentPreview /></Attachment>
                              </Attachments>
                            )
                            : null)}
                      </MessageContent>
                    )}
                    {!(streaming && isLast) && <MessageActions message={m} disabled={streaming}
                      onCopy={() => navigator.clipboard?.writeText(textOf(m))}
                      onEdit={() => { setEditing({ id: m.id, text: textOf(m) }); window.dispatchEvent(new CustomEvent('lovbase:replace', { detail: { text: textOf(m) } })) }} />}
                  </>
                ) : (
                  <AssistantTurn message={m} live={isLast && lastLive} answered={!isLast} streaming={streaming}
                    open={!!openWork[m.id]} onToggle={() => setOpenWork((o) => ({ ...o, [m.id]: !o[m.id] }))}
                    status={liveStatus(m)} since={turnStartedAt || runStartedAt || undefined}
                    undo={{ done: undone, busy: undoing || streaming, run: doUndo }} onFocus={onFocus}
                    build={isLast ? { projectId, appId, onSteps } : undefined}
                    onAnswer={(text) => sendMessage({ text })}
                    onRetry={isLast ? () => regenerate() : undefined} />
                )}
              </Message>
            )
          })}
          {resuming && !streaming && !creditNotice && jobState?.status !== 'finalizing' && (
            <div className="w-full space-y-2">
              {progress?.text && <Reply>{progress.text}</Reply>}
              {/* The same rows the live view draws, so a reload does not change the language the
                  turn is written in. A build's panel sits under its own step here as it does
                  there — the panel used to be a separate block and this list hid the step to
                  avoid saying it twice, and once the block moved inside the step the hiding was
                  hiding the only place it could appear. */}
              {progress?.steps?.length ? (
                <div className="space-y-1">
                  {progress.steps.map((st, i) => {
                    const Icon = STEP_ICON[`tool-${st.tool}`] ?? Database
                    const label = toolLabel(t, `tool-${st.tool}`)
                    const building = !st.done && st.tool === 'edit_app'
                    return (
                      <div key={`${st.tool}-${i}`} className="text-[12.5px]">
                        <div className="flex min-h-7 items-center gap-2 min-w-0">
                          {st.done
                            ? <Icon className="size-3.5 shrink-0 text-fg-dim" strokeWidth={1.75} />
                            : <Spinner className="size-3.5 text-fg-dim" strokeWidth={1.75} />}
                          <span className="text-fg-mid truncate">{st.done ? label : `${label}…`}</span>
                        </div>
                        {building && <BorisPanel projectId={projectId} appId={appId} onSteps={onSteps} onFocus={onFocus} />}
                      </div>
                    )
                  })}
                </div>
              ) : null}
              {/* Known jobs have one durable status above the composer. A background job with
                  no chat output (including a queued publish) does not imply a lost connection. */}
              {/* The reply on screen already ends on its live line when its run is open; a second
                  line under it saying "syncing" or "working" was the same news twice. */}
              {lastLive ? null : !jobState && !progress?.text && !progress?.steps?.length ? (
                <div className="flex items-center gap-2 text-[12.5px] text-fg-dim">
                  <Spinner className="size-3.5" /> {t('chat.syncing', 'Syncing task progress…')}
                </div>
              ) : <LiveLine status={waitingForRun ? jobStatusLabel(t, jobState!) : t('chat.working', 'Working')} since={runStartedAt || undefined} />}
            </div>
          )}
          {/* What is happening, for as long as nothing else on screen says it.
              Before the first token there is no assistant message to sign, so the header stands on
              its own; once there is one it is already signed and only the status line is needed.
              Either way it stays for the whole turn rather than just its opening — the silences
              between tool calls are exactly where "is anything happening" gets asked. */}
          {/* The same box the real turn arrives in, so the swap is invisible.
              This stood in as a plain full-width div, and the assistant message that replaced it
              is a `Message` — a different width, a different gap, a different element in the same
              place. The screen jumped at the first token every single time, for no reason a reader
              could name. Wearing the same shape, the only thing that changes is what is inside. */}
          {streaming && last?.role !== 'assistant' && (
            <Message from="assistant" className="group/msg relative max-w-full gap-1">
              <LiveLine status={liveStatus()} since={turnStartedAt || undefined} />
            </Message>
          )}
          {checking && !creditNotice && <p role="status" className="flex items-center gap-2 text-[12.5px] text-fg-dim"><Spinner className="size-3.5" />{t('chat.checking', 'Checking task status…')}</p>}
          {checkFailed && <p role="status" className="text-[12.5px] text-fg-dim">{t('chat.checkFailed', 'Could not confirm task status. Try again shortly; unsent content is still in the composer.')}</p>}
          {creditNotice && <OutOfCreditsSignal />}
          {error && tooBusy(error) && (
            <div className="rounded-xl border border-edge bg-panel px-4 py-3.5">
              <p className="text-[13.5px] font-medium">{t('chat.busy.title', 'Too many builds at once')}</p>
              <p className="text-[12.5px] text-fg-dim mt-1">{t('chat.busy.hint', 'Each build takes a container and they are all taken. Send it again in a moment — this one cost nothing.')}</p>
            </div>
          )}
          {error && restarting(error) && (
            <div className="rounded-xl border border-edge bg-panel px-4 py-3.5">
              <p className="text-[13.5px] font-medium">{t('chat.restarting.title', 'The service is updating')}</p>
              <p className="text-[12.5px] text-fg-dim mt-1">{t('chat.restarting.hint', 'It takes a few seconds. Send it again — this one cost nothing.')}</p>
            </div>
          )}
          {creditNotice && (
            <Card className="border border-edge bg-panel py-3.5 text-fg ring-0">
            <CardContent className="px-4">
              <p className="text-[13.5px] font-medium">{recovery
                ? t('chat.recovery.title', 'This turn stopped because the usage ran out')
                : freeBudget
                  ? t('chat.freeBudget.title', 'Free building is paused until next month')
                  : t('chat.outOfCredits.title', 'This month’s usage is spent')}</p>
              {jobState?.recovery ? <RecoveryStatus job={jobState} projectId={projectId} /> : <p className="text-[12.5px] text-fg-dim mt-1">{freeBudget
                ? t('chat.freeBudget.hint', 'This month the free plan has used everything set aside for it. What you have left is kept. Upgrade to keep building now; your apps and data keep working either way. This message was not started.')
                : (state.user?.plan ?? 'free') === 'free'
                  ? t('chat.outOfCredits.hintFree', 'Upgrade to keep building, or wait for next month. Your apps and data keep working. This message was not started.')
                  : t('chat.outOfCredits.hint', 'Allow more usage in Settings to continue now, or wait for the next period. This message was not started.')}</p>}
              {/* A paid plan goes on by allowing more this month; Free has nothing to bill, so it upgrades. */}
              <div className="mt-3 flex items-center gap-2">
                {state.user.role !== 'owner'
                  ? <p className="text-[12.5px] text-fg-mid">{t('chat.askOwner', 'An owner of this workspace can change its plan and spending limit.')}</p>
                  : state.user.plan === 'free'
                  ? <UpgradeButton workspace={state.user} source="out_of_credits"
                      className="inline-block px-3.5 py-1.5 text-[12.5px] rounded-full bg-fg text-ink font-medium">{t('chat.seePlans', 'See plans')}</UpgradeButton>
                  : <Button size="sm" className="rounded-full px-3" onClick={() => openSettings('billing')}>{t('chat.raiseLimit', 'Set spending limit')}</Button>}
              </div>
            </CardContent>
            </Card>
          )}
          {error && !creditNotice && !tooBusy(error) && !restarting(error) && chatErrorKind(error) !== 'conflict' && (
            <div className="flex min-h-7 items-start gap-2 py-1 text-[12.5px]">
              <CircleAlert className="mt-px size-3.5 shrink-0 text-warn" />
              <span className="flex-1 whitespace-pre-wrap break-words text-fg-mid">{computerError(t, error.message) ?? error.message}</span>
            </div>
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className="shrink-0 bg-ink">
        <div className="px-3 pt-3 pb-2">
          {/* While a turn streams, the transcript already shows what is running; this line is for
              what it cannot show — waiting in the queue, starting, finishing, failing, publishing. */}
          {jobState && !creditNotice && jobState.status !== 'succeeded'
            && !((streaming || resuming) && activeJob(jobState) && jobState.status !== 'finalizing' && jobState.operation !== 'publish') && (
            <div className="mb-2 flex items-center gap-2 px-1 text-[12px] text-fg-dim">
              {['failed', 'interrupted', 'cancelled'].includes(jobState.status)
                ? <CircleX className="size-3.5 text-red-600" />
                : <Spinner className="size-3.5" />}
              <span>{jobStatusLabel(t, jobState)}</span>
            </div>
          )}
          {editing && (
            <div className="mb-2 flex items-center gap-2 rounded-full border border-edge bg-panel py-1 pl-3 pr-1 text-[12.5px] text-fg-mid">
              <Pencil className="size-3.5 text-fg-dim shrink-0" />
              <span className="truncate flex-1">{t('chat.editing', 'Editing this message; sending regenerates from here')}</span>
              <IconBtn title={t('chat.editing.cancel', 'Stop editing')} onClick={() => setEditing(null)}><X className="size-3.5" /></IconBtn>
            </div>
          )}
          <Composer
            submitDisabled={settling || checking || resuming && !streaming}
            onActivity={draftChanged}
            status={status} tiers={state.tiers} tier={tier} onTier={pickTier} listFiles={listFiles}
            placeholder={t('chat.placeholder', 'What should change? Schema, interface, data. Use @ to reference a file')} hint={hint}
            // Both halves of stopping: the reading, and the work being read.
            onStop={() => { stop(); void abortTurn({ data: { projectId, appId } }) }}
            onSubmit={async (msg) => {
              if (settling || checking) throw new Error('Task is finishing')
              setResuming(false)
              if (streaming) { await steer(msg.text, msg.files); return }
              if (editing) {
                const at = messages.findIndex((m) => m.id === editing.id)
                setEditing(null)
                if (at >= 0) {
                  setMessages(messages.slice(0, at))
                  try { await truncate({ data: { projectId, messageId: editing.id } }) } catch { /* the resend rewrites it anyway */ }
                }
              }
              track('message_sent', { hasFiles: msg.files.length > 0 })
              // Clear the composer only after HTTP accepts the submission. Rejections retain
              // text AND attachments, and are never automatically sent again.
              await sendAccepted(msg.text, msg.files)
            }}
          />
        </div>
      </div>

    </div>
  )
}

/** A save acknowledgment survives reconnection and remains distinct from preview availability. */
function RecoveryStatus({ job, projectId }: { job: JobState; projectId: string }) {
  const t = useT()
  const [now, setNow] = useState(Date.now)
  const [creditLeft, setCreditLeft] = useState(0)
  const balance = useServerFn(chatCreditBalance)
  const active = activeJob(job)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active])
  useEffect(() => {
    let cancelled = false
    const check = () => { void balance({ data: { projectId } }).then(left => { if (!cancelled) setCreditLeft(left) }).catch(() => {}) }
    check()
    const timer = active ? setInterval(check, 10_000) : undefined
    window.addEventListener('focus', check)
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener('focus', check) }
  }, [projectId, active, balance])
  const labels = {
    saving: t('chat.recovery.saving', 'Usage limit reached. Saving completed changes…'),
    preview: t('chat.recovery.preview', 'Changes saved. Updating the preview with a 30-second attempt budget…'),
    cleanup: t('chat.recovery.cleanup', 'Changes saved. Finishing the preview update safely…'),
    ready: t('chat.recovery.ready', 'Changes and preview saved. Allow more usage to finish the remaining work.'),
    oldPreview: t('chat.recovery.oldPreview', 'Changes saved. The preview was not updated; showing the last successful version.'),
    noPreview: t('chat.recovery.noPreview', 'Changes saved. A preview is not available yet. Allow more usage to check and finish the work.'),
    saveFailed: t('chat.recovery.saveFailed', 'Changes could not be fully saved. Please retry saving.'),
    checking: t('chat.checking', 'Checking task status…'),
  }
  const startedAt = job.recovery?.finalizingStartedAt
  return <div role="status" aria-live="polite" className="text-[12.5px] text-fg-dim mt-1 space-y-1">
    <p>{labels[recoveryMessage(job, now)]}</p>
    {active && startedAt && <p className="tabular-nums">{t('chat.recovery.elapsed', 'Saving · {seconds}s elapsed').replace('{seconds}', String(Math.max(0, Math.floor((now - startedAt) / 1000))))}</p>}
    {creditLeft > 0 && <p>{active
      ? t('chat.recovery.toppedUp', 'There is usage to spend again. You can continue once saving finishes.')
      : t('chat.recovery.canContinue', 'There is usage to spend. Send a message when you are ready to continue.')}</p>}
  </div>
}

/** Consecutive tool parts become one run; text/file parts stay as they are. */
type Group = { kind: 'text'; text: string } | { kind: 'file'; part: any } | { kind: 'tools'; parts: ToolUIPart[] } | { kind: 'ask'; part: ToolUIPart }
function groupParts(parts: UIMessage['parts']): Group[] {
  const out: Group[] = []
  for (const part of parts) {
    if (part.type === 'text') { if (part.text.trim()) out.push({ kind: 'text', text: part.text }); continue }
    if (part.type === 'file') { out.push({ kind: 'file', part }); continue }
    if (isToolUIPart(part)) {
      if (part.type === 'tool-ask_user') { out.push({ kind: 'ask', part }); continue }
      const last = out[out.length - 1]
      const toolPart = part as ToolUIPart
      if (last?.kind === 'tools') last.parts.push(toolPart); else out.push({ kind: 'tools', parts: [toolPart] })
    }
  }
  return out
}

/** What the agent is doing right now, from its latest tool call. */
function statusFor(t: T, last?: UIMessage): string {
  const tools = last?.parts.filter(isStaticToolUIPart) ?? []
  const tool = tools[tools.length - 1]
  if (!tool) return t('chat.status.thinking', 'Thinking…')
  const busy = tool.state !== 'output-available' && tool.state !== 'output-error'
  const wrapping = t('chat.status.wrappingUp', 'Putting the result together…')
  switch (tool.type) {
    case 'tool-get_schema': return t('chat.status.readingSchema', 'Reading the schema…')
    case 'tool-load_skill': return t('chat.status.loadingSkill', 'Loading modelling know-how…')
    case 'tool-query': return busy ? t('chat.status.querying', 'Running SQL…') : wrapping
    case 'tool-propose_schema': return busy ? t('chat.status.creatingTables', 'Creating tables…') : wrapping
    case 'tool-sketch_app': return busy ? t('chat.status.sketching', 'Sketching the interface…') : t('chat.status.sketched', 'Starting on the pages…')
    case 'tool-edit_app': return busy ? t('chat.status.boris', 'Boris is writing the interface, usually two to five minutes…') : wrapping
    case 'tool-edit_app_files': case 'tool-write_app_file': case 'tool-edit_app_file': return t('chat.status.editingCode', 'Editing the interface code…')
    case 'tool-run_app_command': return t('chat.status.checkingCode', 'Checking the code…')
    case 'tool-check_app_preview': return t('chat.status.checkingPreview', 'Opening the preview to check it…')
    case 'tool-fetch_reference': return t('chat.status.fetchReference', 'Fetching external reference…')
    case 'tool-read_reference': return t('chat.status.readReference', 'Reading reference source…')
    case 'tool-copy_reference_files': return t('chat.status.copyReference', 'Copying reference files…')
    case 'tool-search_app_files': case 'tool-read_app_files': case 'tool-read_app_file': case 'tool-list_app_files': return t('chat.status.readingCode', 'Reading the interface code…')
  }
  return t('chat.status.thinking', 'Thinking…')
}


/** Lovable-style question card: radio options, a free-text option, skip / next. The pick is sent as the user's next message. */
function AskCard({ part, answered, disabled, onAnswer }: { part: ToolUIPart; answered: boolean; disabled: boolean; onAnswer: (text: string) => void }) {
  const t = useT()
  const inp = (part.input ?? {}) as { question?: string; options?: { label: string; description?: string }[] }
  const options = inp.options ?? []
  const [picked, setPicked] = useState(0)
  const [custom, setCustom] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  if (!inp.question) return null
  if (answered || collapsed)
    return (
      <button onClick={() => setCollapsed(false)} disabled={answered} className="w-full text-left rounded-xl border border-edge bg-panel px-4 py-3 text-[13px] text-fg-mid cursor-pointer disabled:cursor-default">
        <span className="text-fg-dim">{t('chat.ask.label', 'Question')} · </span>{inp.question}
      </button>
    )
  const isCustom = picked === options.length
  const answer = isCustom ? custom.trim() : options[picked]?.label ?? ''
  return (
    <div className="w-full rounded-xl border border-edge bg-panel overflow-hidden animate-in fade-in slide-in-from-bottom-1 duration-300">
      <div className="px-4 py-3.5 flex items-start gap-3 border-b border-edge/70">
        <p className="flex-1 text-[14px] leading-snug text-fg">{inp.question}</p>
        <button onClick={() => setCollapsed(true)} className="-my-0.5 -mr-1.5 grid size-6 shrink-0 place-items-center rounded-full text-fg-dim hover:bg-fg/[0.06] hover:text-fg cursor-pointer" title={t('chat.ask.collapse', 'Collapse')} aria-label={t('chat.ask.collapse', 'Collapse')}>
          <ChevronsDownUp className="size-3.5" />
        </button>
      </div>
      <div className="px-3 py-2 space-y-0.5">
        {options.map((o, i) => (
          <button key={i} onClick={() => setPicked(i)}
            className="w-full flex items-start gap-3 px-2 py-2 rounded-lg text-left hover:bg-panel-2/70 cursor-pointer">
            <Radio on={picked === i} />
            <span className="min-w-0">
              <span className={`block text-[13px] leading-snug ${picked === i ? 'text-fg font-medium' : 'text-fg-mid'}`}>{o.label}</span>
              {o.description && <span className="block text-[12px] text-fg-dim leading-snug mt-0.5">{o.description}</span>}
            </span>
          </button>
        ))}
        <div className="flex items-center gap-3 px-2 py-2">
          <button onClick={() => setPicked(options.length)} className="cursor-pointer shrink-0"><Radio on={isCustom} /></button>
          <input value={custom} onFocus={() => setPicked(options.length)} onChange={(e) => setCustom(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && answer) onAnswer(answer) }}
            placeholder={t('chat.ask.custom', 'Write your own…')} className="flex-1 min-w-0 bg-transparent border border-edge rounded-full px-3.5 py-1.5 text-[13px] text-fg placeholder:text-fg-dim focus:border-edge-strong" />
        </div>
      </div>
      <div className="px-3 py-2.5 border-t border-edge/70 flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" className="rounded-full px-3 text-fg-mid" disabled={disabled}
          onClick={() => onAnswer(t('chat.ask.skipMessage', 'Skip this question and use your own judgement.'))}>{t('chat.ask.skip', 'Skip')}</Button>
        <Button size="sm" className="rounded-full px-3.5" disabled={disabled || !answer}
          onClick={() => answer && onAnswer(answer)}>{t('chat.ask.next', 'Next')}</Button>
      </div>
    </div>
  )
}
function Radio({ on }: { on: boolean }) {
  return (
    <span className={`mt-0.5 size-4 rounded-full border shrink-0 grid place-items-center ${on ? 'border-fg' : 'border-edge-strong'}`}>
      {on && <span className="size-2 rounded-full bg-fg" />}
    </span>
  )
}

type Undo = { done: string[]; busy: boolean; run: (bookmark: string) => void }

const isSchemaChange = (p: ToolUIPart) => p.type === 'tool-query' && (p.output as any)?.kind === 'ddl'

/**
 * One run often changes the schema in several statements — a table, its labels, a second table.
 * Fold them into one result that undoes back to before the first of them.
 */
function mergedResults(parts: ToolUIPart[]): ToolUIPart[] {
  const out: ToolUIPart[] = []
  let schema: { kind: 'ddl'; statements: string[]; bookmark?: string } | null = null
  for (const p of parts) {
    if (!isSchemaChange(p)) { out.push(p); continue }
    const o = p.output as any
    const sql = String((p.input as any)?.sql ?? '')
    if (!schema) {
      schema = { kind: 'ddl', statements: [sql], bookmark: o.bookmark }
      out.push({ ...p, output: schema } as ToolUIPart)
      continue
    }
    schema.statements.push(sql)
    schema.bookmark ??= o.bookmark
  }
  return out
}

/**
 * One run of tool calls, a line each. What they produced is shown once, under the finished reply: a
 * card here would repeat the lines above it and move down with every step that joined them.
 */
function ToolRun({ parts, onFocus, live }: {
  parts: ToolUIPart[]
  onFocus?: (pane: Pane, file?: string) => void
  /** Where a running build shows its work; only the turn on screen has one. */
  live?: LiveBuild
}) {
  const runningId = parts.find(isRunning)?.toolCallId
  /**
   * One step open at a time, and by default it is the one that is happening.
   *
   * Folding by count was the wrong instinct: what a reader wants collapsed is not the repetitive,
   * it is the finished. Attention has one place at any moment, so the transcript does too — the
   * step being worked on opens itself and shows its working, and closes when the next one starts.
   * Everything else is a quiet line that opens if asked.
   *
   * Derived, not synchronised. The obvious shape is an effect that pushes `openId` whenever the
   * running step changes, and it is wrong twice: it makes the open step arrive a render late, and
   * it adds a setState that fires on a value changing under it — in a component that re-renders on
   * every token of a stream. A choice is remembered *against* the step it was made during, so the
   * moment the work moves on the choice lapses and the default takes over. No effect, no writes.
   */
  const [pick, setPick] = useState<{ id?: string; against?: string }>({})
  const openId = pick.against === runningId ? pick.id : runningId

  return (
    <div className="flex w-full flex-col gap-px">
      {parts.map((p) => (
        <ToolStep key={p.toolCallId} part={p} onFocus={onFocus} live={live}
          open={openId === p.toolCallId}
          onToggle={() => setPick({ id: openId === p.toolCallId ? undefined : p.toolCallId, against: runningId })} />
      ))}
    </div>
  )
}

const isRunning = (p: ToolUIPart) => p.state !== 'output-available' && p.state !== 'output-error'

/**
 * A result is something that happened. `ok: false` is not one, whatever else the output carries:
 * the step row already says it failed, and a card under it announcing a finished interface is the
 * transcript arguing with itself.
 */
const isResult = (p: ToolUIPart) => (isSchemaChange(p) || p.type === 'tool-edit_app')
  && p.state === 'output-available' && !(p.output as any)?.error && (p.output as any)?.ok !== false

const STEP_ICON: Record<string, typeof Database> = {
  'tool-get_schema': Database, 'tool-propose_schema': Wand2, 'tool-query': Table2, 'tool-load_skill': Lightbulb,
  'tool-read_app_files': FileCode, 'tool-edit_app_files': FilePen, 'tool-search_app_files': Search,
  'tool-list_app_files': FolderTree, 'tool-read_app_file': FileCode, 'tool-write_app_file': FilePen, 'tool-edit_app_file': FilePen, 'tool-run_app_command': Terminal, 'tool-check_app_preview': AppWindow, 'tool-edit_app': Sparkles, 'tool-sketch_app': PencilRuler,
  'tool-fetch_reference': Search, 'tool-read_reference': FileCode, 'tool-copy_reference_files': Copy,
}
/** Where on the right this step's work can be seen (Manus's "computer" panel is our workspace). */
function focusFor(part: ToolUIPart): { pane: Pane; file?: string } | null {
  const inp = part.input as any
  switch (part.type) {
    case 'tool-get_schema': case 'tool-propose_schema': return { pane: 'database' }
    case 'tool-query': return { pane: 'database' }
    case 'tool-search_app_files': case 'tool-list_app_files': return { pane: 'code' }
    case 'tool-read_app_files': case 'tool-edit_app_files': return { pane: 'code', file: inp?.files?.[0]?.path }
    case 'tool-read_app_file': case 'tool-write_app_file': case 'tool-edit_app_file': return { pane: 'code', file: inp?.path }
    case 'tool-edit_app': case 'tool-check_app_preview': case 'tool-sketch_app': return { pane: 'preview' }
    default: return null
  }
}

/**
 * One step: its icon, what it does, its subject, its state (a spinner, a cross, the lines it
 * changed). Pressed, it opens in place: an edit as its diff, anything else as what it returned.
 *
 * The line is the same whether it is running or finished, so the timeline does not reflow as steps
 * complete. What changes is the icon, and whether the detail beneath it is showing.
 */
function ToolStep({ part, onFocus, open, onToggle, live }: {
  part: ToolUIPart; onFocus?: (pane: Pane, file?: string) => void
  open: boolean; onToggle: () => void
  live?: LiveBuild
}) {
  const t = useT()
  const out = part.output as any
  const label = toolLabel(t, part.type)
  const target = targetOf(part)
  const Icon = STEP_ICON[part.type] ?? Database
  const focus = focusFor(part)
  const running = isRunning(part)
  const failed = isFailed(part)
  // A build's working is the panel: its own steps, and the code arriving a character at a time.
  // Everything else shows what it returned, and an edit what it changed.
  const boris = running && part.type === 'tool-edit_app' && live
  const hasDetail = boris || !!out || editsOf(part).length > 0
  const [added, removed] = changedFiles([part]).reduce(([a, r], f) => [a + f.added, r + f.removed], [0, 0])
  const error: string | undefined = out?.error ? String(out.error) : part.state === 'output-error' ? (part as any).errorText : undefined
  // What the step found, when the row does not already say it: a file step's subject is its file.
  const sub = running || error || FILE_STEPS.has(part.type) ? '' : summarize(t, part)
  const act = () => (hasDetail ? onToggle() : focus && onFocus?.(focus.pane, focus.file))
  return (
    <div className="text-[12.5px] animate-in fade-in duration-300">
      {/* A named group: the message around it is a `group` too, and an unnamed `group-hover` lit
          every row, and showed every row's arrow, whenever the pointer was anywhere in the reply. */}
      <div className={`group/step relative -mx-2.5 rounded-full transition-colors hover:bg-fg/[0.06] ${open ? 'bg-fg/[0.06]' : ''}`}>
        <button type="button" onClick={act} aria-expanded={hasDetail ? open : undefined}
          className={`flex min-h-7 w-full min-w-0 items-center gap-2 rounded-full px-2.5 text-left transition-[padding] cursor-pointer select-none focus-visible:outline-offset-0 ${
            focus && onFocus ? 'group-hover/step:pr-8 group-has-focus-visible/step:pr-8 pointer-coarse:pr-8' : ''}`}>
          {/* The icon says what kind of step this is; under the pointer, or open, that it unfolds. */}
          {running
            ? <Spinner className="size-3.5 text-fg-dim" strokeWidth={1.75} />
            : (
              <span className="grid size-3.5 shrink-0 place-items-center text-fg-dim [&>*]:col-start-1 [&>*]:row-start-1">
                <Icon className={`size-3.5 transition-opacity ${hasDetail ? `group-hover/step:opacity-0 ${open ? 'opacity-0' : ''}` : ''}`} strokeWidth={1.75} />
                {hasDetail && <ChevronRight className={`size-3.5 transition-[opacity,rotate] group-hover/step:opacity-100 ${open ? 'rotate-90' : 'opacity-0'}`} />}
              </span>
            )}
          <span className={`shrink-0 group-hover/step:text-fg ${open ? 'text-fg' : 'text-fg-mid'}`}>{running ? `${label}…` : label}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg-dim" title={target || undefined}>{target}</span>
          {error
            ? <span className="max-w-[45%] truncate text-warn" title={error}>{error}</span>
            : sub ? <span className="max-w-[40%] shrink-0 truncate text-[11.5px] text-fg-dim">{sub}</span> : null}
          {failed ? <X className="size-3.5 shrink-0 text-warn" /> : <Lines added={added} removed={removed} />}
        </button>
        {focus && onFocus && (
          <button type="button" onClick={() => onFocus(focus.pane, focus.file)} title={t('chat.openRight', 'Open on the right')}
            aria-label={t('chat.openRight', 'Open on the right')}
            className="absolute right-0.5 top-0.5 grid size-6 place-items-center rounded-full text-fg-dim opacity-0 transition-opacity hover:bg-fg/[0.08] hover:text-fg focus-visible:opacity-100 focus-visible:outline-offset-0 group-hover/step:opacity-100 group-has-focus-visible/step:opacity-100 pointer-coarse:opacity-100 cursor-pointer">
            <ArrowUpRight className="size-3.5" />
          </button>
        )}
      </div>
      {open && boris && (
        <BorisPanel {...live!} onFocus={onFocus} />
      )}
      {open && !boris && hasDetail && (
        <div className="mt-1 mb-2 pl-5.5"><StepDetail part={part} /></div>
      )}
    </div>
  )
}

/** Steps whose subject is a file: the row names it, so a count of files beside it says nothing more. */
const FILE_STEPS = new Set(['tool-read_app_files', 'tool-edit_app_files', 'tool-read_app_file', 'tool-write_app_file', 'tool-edit_app_file', 'tool-read_reference'])

/** An open step: an edit as the lines it changed, anything else as what it returned. */
function StepDetail({ part }: { part: ToolUIPart }) {
  const t = useT()
  const files = editsOf(part)
  const out = part.output as any
  // An edit that went through is its diff; one that did not also shows why.
  const showOutput = !!out && (!files.length || isFailed(part))
  return (
    <div className="space-y-2">
      {files.map((f, i) => <DiffPanel key={`${f.path}-${i}`} path={f.path} edits={f.edits} content={f.content} />)}
      {showOutput && (
        <Panel title={t('chat.step.output', 'Output')} copy={typeof out === 'string' ? out : JSON.stringify(out, null, 2)}>
          <div className="px-3 py-2 text-fg-dim"><ToolOutputView type={part.type} input={part.input} output={out} /></div>
        </Panel>
      )}
    </div>
  )
}

/** Part of a step's detail on a panel of its own: a title and a copy button over what it holds. */
function Panel({ title, copy, children }: { title: string; copy?: string; children: React.ReactNode }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  return (
    <div className="overflow-hidden rounded-lg border border-edge bg-panel">
      <div className="flex h-7 items-center gap-2 border-b border-edge pl-3 pr-1">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-dim">{title}</span>
        {copy !== undefined && (
          <button type="button" title={copied ? t('chat.copied', 'Copied') : t('chat.copy', 'Copy')} aria-label={t('chat.copy', 'Copy')}
            onClick={() => { void navigator.clipboard?.writeText(copy); setCopied(true); setTimeout(() => setCopied(false), 1200) }}
            className="grid size-6 place-items-center rounded-full text-fg-dim hover:bg-fg/[0.06] hover:text-fg cursor-pointer">
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          </button>
        )}
      </div>
      <div className="max-h-80 overflow-auto">{children}</div>
    </div>
  )
}

/** Past this many lines a diff stops: the file itself is a press away on the right. */
const DIFF_LINES = 400

function DiffPanel({ path, edits, content }: { path: string; edits: { find: string; replace: string }[]; content?: string }) {
  const t = useT()
  const lines: DiffLine[] = content !== undefined
    ? content.split('\n').map((text) => ({ kind: 'add', text }))
    : edits.flatMap((e, i) => [...(i > 0 ? [{ kind: 'gap', text: '' } as DiffLine] : []), ...diffOf(e.find, e.replace)])
  const shown = lines.slice(0, DIFF_LINES)
  return (
    <Panel title={path} copy={content ?? edits.map((e) => e.replace).join('\n\n')}>
      <div className="py-1 font-mono text-[11.5px] leading-[18px]">
        {shown.map((line, i) => line.kind === 'gap'
          ? <div key={i} className="px-3 text-fg-dim/60 select-none">⋯</div>
          : (
            <div key={i} className={`flex px-3 whitespace-pre-wrap break-words ${line.kind === 'add' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : line.kind === 'del' ? 'bg-red-500/10 text-red-700 dark:text-red-300' : 'text-fg-dim'}`}>
              <span className="w-4 shrink-0 select-none opacity-60">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</span>
              <span className="min-w-0 flex-1">{line.text || ' '}</span>
            </div>
          ))}
        {lines.length > DIFF_LINES && <div className="px-3 text-fg-dim">{t('chat.step.more', '{n} more lines').replace('{n}', String(lines.length - DIFF_LINES))}</div>}
      </div>
    </Panel>
  )
}

/** Lines gained and lost, green and red; nothing at all when neither. */
function Lines({ added, removed }: { added: number; removed: number }) {
  if (added + removed === 0) return null
  return (
    <span className="flex shrink-0 gap-1 font-mono text-[11px] tabular-nums">
      {added > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{added}</span>}
      {removed > 0 && <span className="text-red-600 dark:text-red-400">−{removed}</span>}
    </span>
  )
}

/**
 * One reply, as a finished turn reads: its work folded to one line at the top, the answer, what it
 * produced (schema changes, the interface, the files it changed), and a quiet foot saying what it
 * took. While it is still being written it shows every step as it happens, and one live line at
 * the end saying what it is doing now and for how long — the only place that says so.
 */
function AssistantTurn({ message, live, answered, streaming, open, onToggle, status, since, undo, onFocus, build, onAnswer, onRetry }: {
  message: UIMessage; live: boolean; answered: boolean; streaming: boolean
  open: boolean; onToggle: () => void
  status: string; since?: number
  undo: Undo
  onFocus?: (pane: Pane, file?: string) => void
  build?: LiveBuild
  onAnswer: (text: string) => void
  onRetry?: () => void
}) {
  const groups = groupParts(message.parts)
  const tools = groups.flatMap((g) => (g.kind === 'tools' ? g.parts : []))
  const foldable = !live && tools.length > 0
  // The answer is the last thing it said; what it said on the way there is part of the work.
  let answer = -1
  if (foldable) for (let i = groups.length - 1; i >= 0; i--) if (groups[i].kind === 'text') { answer = i; break }
  const folded = (g: Group, i: number) => foldable && (g.kind === 'tools' || (g.kind === 'text' && i !== answer))
  const render = (g: Group, i: number) => {
    if (g.kind === 'text') return <Reply key={i}>{g.text}</Reply>
    if (g.kind === 'file')
      return (
        <Attachments key={i} variant="inline">
          <Attachment data={{ ...g.part, id: `${message.id}-${i}` }}><AttachmentPreview /></Attachment>
        </Attachments>
      )
    if (g.kind === 'ask') return <AskCard key={i} part={g.part} answered={answered} disabled={streaming} onAnswer={onAnswer} />
    return <ToolRun key={i} parts={g.parts} onFocus={onFocus} live={build} />
  }
  const work = groups.flatMap((g, i) => (folded(g, i) ? [render(g, i)] : []))
  const rest = groups.flatMap((g, i) => (folded(g, i) ? [] : [render(g, i)]))
  const results = foldable ? mergedResults(tools.filter(isResult)) : []
  return (
    <>
      {foldable && <WorkLine tools={tools} meta={message.metadata} open={open} onToggle={onToggle} />}
      {foldable && open && work.length > 0 && <div className="ml-[7px] space-y-2 border-l border-edge pb-1 pl-3 text-sm wrap-anywhere">{work}</div>}
      {rest.length > 0 && (
        // Not clipped: a step's pill reaches a little past the text on both sides, and cutting it
        // there squared its ends off. Long words wrap; code and tables scroll in their own boxes.
        <MessageContent className="w-full gap-2 overflow-visible wrap-anywhere">{rest}</MessageContent>
      )}
      {results.map((p, i) => <ResultCard key={i} part={p} undo={undo} />)}
      {foldable && <ChangesCard tools={tools} onFocus={onFocus} />}
      {live
        ? <LiveLine status={status} since={since} />
        : <TurnFooter message={message} tools={tools} disabled={streaming} onRetry={onRetry} />}
    </>
  )
}

/**
 * A reply's words, set for a side panel rather than a page: headings a step above the text instead
 * of a page title, and tables plain — no copy / download / full-screen bar over a three-row table.
 */
function Reply({ children }: { children: string }) {
  return (
    <MessageResponse controls={{ table: false, code: { copy: true, download: false }, mermaid: true }}
      className="lb-reply leading-relaxed [&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-[16px] [&_h1]:font-semibold [&_h2]:mt-4 [&_h2]:mb-1.5 [&_h2]:text-[15px] [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1 [&_h3]:text-[14px] [&_h3]:font-semibold [&_h4]:text-[14px] [&_h4]:font-semibold">
      {children}
    </MessageResponse>
  )
}

/** "Read 3 files, edited 2 files, ran 1 command", in the reader's language. */
function describeWork(t: T, tl: Tally): string {
  const say = (key: string, one: string, many: string, n: number) =>
    n === 1 ? t(`${key}1`, one) : t(key, many).replace('{n}', String(n))
  const parts = [
    tl.read && say('chat.work.read', 'read 1 file', 'read {n} files', tl.read),
    tl.edited && say('chat.work.edited', 'edited 1 file', 'edited {n} files', tl.edited),
    tl.searched && say('chat.work.searched', 'searched once', 'searched {n} times', tl.searched),
    tl.sql && say('chat.work.sql', 'ran 1 query', 'ran {n} queries', tl.sql),
    tl.schema && say('chat.work.schema', 'changed the schema', 'changed the schema {n} times', tl.schema),
    tl.commands && say('chat.work.commands', 'ran 1 command', 'ran {n} commands', tl.commands),
    tl.builds && say('chat.work.builds', 'generated the interface', 'generated the interface {n} times', tl.builds),
    tl.other && say('chat.work.other', '1 other step', '{n} other steps', tl.other),
    tl.failed && t('chat.work.failed', '{n} failed').replace('{n}', String(tl.failed)),
  ].filter((p): p is string => !!p)
  const text = parts.join(t('chat.work.sep', ', '))
  return text.charAt(0).toUpperCase() + text.slice(1)
}

const tookLabel = (t: T, ms: number) => t('chat.work.took', 'Took {d}').replace('{d}', took(ms))

/** A finished turn's work, one line: what it took, what it did, the lines it changed. Pressed, its steps. */
function WorkLine({ tools, meta, open, onToggle }: { tools: ToolUIPart[]; meta: unknown; open: boolean; onToggle: () => void }) {
  const t = useT()
  const tl = tally(tools)
  const ms = (meta as TurnMeta | undefined)?.ms
  const [added, removed] = changedFiles(tools).reduce(([a, r], f) => [a + f.added, r + f.removed], [0, 0])
  const Icon = tl.failed > 0 ? CircleAlert : CircleCheck
  return (
    <button type="button" onClick={onToggle} aria-expanded={open}
      className="group/work -mx-2.5 flex min-h-7 w-[calc(100%+1.25rem)] min-w-0 items-center gap-2 rounded-full px-2.5 transition-colors text-left text-[12.5px] select-none cursor-pointer hover:bg-fg/[0.06]">
      <Icon className={`size-3.5 shrink-0 ${tl.failed > 0 ? 'text-warn' : 'text-fg-dim'}`} strokeWidth={1.75} />
      {ms ? <><span className="shrink-0 tabular-nums text-fg-mid group-hover/work:text-fg">{tookLabel(t, ms)}</span><span className="shrink-0 text-fg-dim">·</span></> : null}
      <span className="min-w-0 truncate text-fg-dim group-hover/work:text-fg-mid">{describeWork(t, tl)}</span>
      <Lines added={added} removed={removed} />
      <ChevronRight className={`size-3.5 shrink-0 text-fg-dim transition-transform ${open ? 'rotate-90' : ''}`} />
    </button>
  )
}

/** While a turn runs, at its end: what it is doing, and for how long. The one live status on screen. */
function LiveLine({ status, since }: { status: string; since?: number }) {
  return (
    <output className="flex min-h-7 items-center gap-2 text-[13px]">
      <svg width={14} height={14} viewBox="0 0 32 32" aria-hidden className="lb-working shrink-0">
        {logoCells((i) => ({ fill: LOGO_COLORS[i] }), true)}
      </svg>
      <span className="lb-shimmer min-w-0 truncate">{status}</span>
      <Elapsed since={since} />
    </output>
  )
}

/** How many files a turn's card lists before the rest are left to the code pane. */
const CHANGES_SHOWN = 8

/** What a finished turn changed in the code, under its reply: folded, a count; opened, each file. */
function ChangesCard({ tools, onFocus }: { tools: ToolUIPart[]; onFocus?: (pane: Pane, file?: string) => void }) {
  const t = useT()
  const files = changedFiles(tools)
  if (!files.length) return null
  const added = files.reduce((n, f) => n + f.added, 0)
  const removed = files.reduce((n, f) => n + f.removed, 0)
  const title = files.length === 1
    ? t('chat.work.changed1', 'Changed 1 file')
    : t('chat.work.changed', 'Changed {n} files').replace('{n}', String(files.length))
  return (
    // Padded, so every hover inside is an inset block with its own corners: a header that filled the
    // card edge to edge kept its rounded bottom once the list opened under it, and notched the card.
    <Collapsible className="mt-1 rounded-xl border border-edge bg-panel p-1">
      <CollapsibleTrigger className="group/changes flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left cursor-pointer hover:bg-fg/[0.06]">
        <FileDiff className="size-3.5 shrink-0 text-fg-dim" strokeWidth={1.75} />
        <span className="text-[12.5px] font-medium text-fg">{title}</span>
        <Lines added={added} removed={removed} />
        <span className="flex-1" />
        <ChevronDown className="size-3.5 shrink-0 text-fg-dim transition-transform group-data-[panel-open]/changes:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mx-1.5 my-1 h-px bg-edge" />
        <div>
          {files.slice(0, CHANGES_SHOWN).map((f) => {
            const at = f.path.lastIndexOf('/')
            return (
              <button key={f.path} type="button" onClick={() => onFocus?.('code', f.path)} title={f.path}
                className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left cursor-pointer hover:bg-fg/[0.06]">
                <FileCode className="size-3.5 shrink-0 text-fg-dim" strokeWidth={1.75} />
                <span className="max-w-[60%] shrink truncate text-[12.5px] text-fg">{f.path.slice(at + 1)}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-dim">{at > 0 ? f.path.slice(0, at) : ''}</span>
                <Lines added={f.added} removed={f.removed} />
              </button>
            )
          })}
          {files.length > CHANGES_SHOWN && onFocus && (
            <button type="button" onClick={() => onFocus('code')}
              className="flex h-8 items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-fg-mid hover:text-fg cursor-pointer">
              {t('chat.work.moreFiles', 'The other {n} files are in the code pane').replace('{n}', String(files.length - CHANGES_SHOWN))}
              <ChevronRight className="size-3.5" />
            </button>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * The foot of a finished reply: what the turn took, quietly ("Took 50s · 6 steps · $0.07"),
 * pressed for the whole of it; the time it ended; and, under the pointer, copy and regenerate.
 * The model, tokens and what each part cost are there for whoever goes looking.
 */
function TurnFooter({ message, tools, disabled, onRetry }: { message: UIMessage; tools: ToolUIPart[]; disabled: boolean; onRetry?: () => void }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const m = (message.metadata ?? {}) as TurnMeta
  const steps = tally(tools).steps
  const cost = m.computer ? t('chat.cost.computer', 'Your computer · no charge')
    : typeof m.credits !== 'number' ? null
    : m.byok && !m.credits ? t('chat.cost.byok', 'Own model · no charge')
    : m.credits > 0 ? usd(m.credits) : null
  const stats = [
    m.ms ? tookLabel(t, m.ms) : null,
    steps ? (steps === 1 ? t('chat.work.steps1', '1 step') : t('chat.work.steps', '{n} steps').replace('{n}', String(steps))) : null,
    cost,
  ].filter((s): s is string => !!s)
  const text = textOf(message)
  if (!stats.length && !text && !m.at) return null
  return (
    <div className="flex min-h-6 items-center gap-1.5 text-[11.5px] text-fg-dim">
      {stats.length > 0 && (
        <Popover>
          <PopoverTrigger className="-mx-2 flex h-6 items-center gap-1 rounded-full px-2 tabular-nums cursor-pointer hover:bg-fg/[0.06] hover:text-fg-mid data-[popup-open]:bg-fg/[0.06]">
            {stats.join(' · ')}
            <ChevronDown className="size-3" />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-[min(380px,calc(100vw-2rem))] p-3">
            <TurnTrace tools={tools} meta={m} stats={stats.join(' · ')} />
          </PopoverContent>
        </Popover>
      )}
      {m.at ? <span className="tabular-nums text-fg-dim/70">{clockOf(m.at)}</span> : null}
      <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
        {text && (
          <IconBtn title={copied ? t('chat.copied', 'Copied') : t('chat.copy', 'Copy')} onClick={() => { void navigator.clipboard?.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1200) }}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </IconBtn>
        )}
        {onRetry && <IconBtn title={t('chat.retry', 'Regenerate')} onClick={onRetry} disabled={disabled}><RefreshCw className="size-3.5" /></IconBtn>}
      </div>
    </div>
  )
}

/** The whole of a turn: its figures, the kinds of step it took, then each step in order. */
function TurnTrace({ tools, meta: m, stats }: { tools: ToolUIPart[]; meta: TurnMeta; stats: string }) {
  const t = useT()
  const tokens = (m.inTokens ?? 0) + (m.outTokens ?? 0)
  const detail = [
    m.model, m.tier,
    tokens ? t('chat.cost.tokens', '{in} in / {out} out tokens').replace('{in}', String(m.inTokens ?? 0)).replace('{out}', String(m.outTokens ?? 0)) : null,
    m.requests !== undefined ? t('chat.cost.requests', '{n} model requests').replace('{n}', String(m.requests)) : null,
    m.cachedTokens !== undefined ? t('chat.cost.cached', '{n} cached input tokens').replace('{n}', String(m.cachedTokens)) : null,
    m.modelCredits !== undefined ? t('chat.cost.breakdown', 'Model {model} / sandbox {sandbox}').replace('{model}', usd(m.modelCredits)).replace('{sandbox}', usd(m.containerCredits ?? 0)) : null,
    m.unmeasuredRequests ? t('chat.cost.unmeasured', '{n} requests have no usage data').replace('{n}', String(m.unmeasuredRequests)) : null,
    m.usageSummaryUnavailable ? t('chat.cost.unavailable', 'Detailed usage is unavailable') : null,
  ].filter((s): s is string => !!s)
  const steps = tools.filter((p) => p.type !== 'tool-ask_user')
  return (
    <div className="flex flex-col gap-2 text-[12px]">
      <div className="flex items-baseline gap-2">
        <span className="font-medium text-fg">{t('chat.work.thisTurn', 'This turn')}</span>
        <span className="ml-auto tabular-nums text-fg-dim">{stats}</span>
      </div>
      {steps.length > 0 && <p className="text-fg-mid">{describeWork(t, tally(steps))}</p>}
      {detail.length > 0 && <p className="text-[11.5px] leading-[18px] text-fg-dim">{detail.join(' · ')}</p>}
      {steps.length > 0 && (
        <>
          <div className="h-px bg-edge" />
          <ol className="flex max-h-72 flex-col overflow-y-auto">
            {steps.map((p) => {
              const Icon = STEP_ICON[p.type] ?? Database
              const target = targetOf(p)
              return (
                <li key={p.toolCallId} className="flex h-6 min-w-0 items-center gap-2">
                  <Icon className="size-3 shrink-0 text-fg-dim" strokeWidth={1.75} />
                  <span className="shrink-0 text-[11.5px] text-fg-mid">{toolLabel(t, p.type)}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-dim">{target}</span>
                  {isFailed(p) && <X className="size-3 shrink-0 text-warn" />}
                </li>
              )
            })}
          </ol>
        </>
      )}
    </div>
  )
}

/** Result of a schema change or UI generation, as text — no card chrome. */
function ResultCard({ part, undo }: { part: ToolUIPart; undo: Undo }) {
  const t = useT()
  const out = part.output as any
  if (isSchemaChange(part)) {
    const statements: string[] = out.statements ?? []
    const bookmark: string | undefined = out.bookmark
    const undone = !!bookmark && undo.done.includes(bookmark)
    return (
      <div className="mt-1 rounded-xl border border-edge bg-panel px-3 py-2">
        <div className="flex min-h-7 items-center gap-2 text-[12.5px]">
          <Table2 className="size-3.5 shrink-0 text-fg-dim" strokeWidth={1.75} />
          <p className="min-w-0 flex-1 truncate font-medium">
            {undone ? t('chat.schema.undone', 'Schema change undone') : t('chat.schema.updated', 'Schema updated')}{' '}
            <span className="text-fg-dim font-normal tabular-nums">· {statements.length === 1
              ? t('chat.schema.statements1', '1 statement')
              : t('chat.schema.statements', '{n} statements').replace('{n}', String(statements.length))}</span>
          </p>
          {bookmark && !undone && (
            <Button variant="outline" size="sm" className="-mr-1 rounded-full" disabled={undo.busy} onClick={() => undo.run(bookmark)}>
              <Undo2 data-icon="inline-start" />
              {t('chat.schema.undo', 'Undo')}
            </Button>
          )}
        </div>
        <ul className={`space-y-0.5 pb-1 pl-5.5 ${undone ? 'line-through opacity-60' : ''}`}>
          {statements.map((sql, i) => (
            <li key={i} className="font-mono text-[11.5px] text-fg-mid truncate" title={sql}>{statementOf(sql)}</li>
          ))}
        </ul>
      </div>
    )
  }
  if (part.type === 'tool-edit_app')
    return (
      <div className="mt-1 rounded-xl border border-edge bg-panel px-3 py-2.5">
        <p className="text-[12.5px] font-medium mb-1">{t('chat.ui.generated', 'Interface generated')} <span className="text-fg-dim font-normal tabular-nums">· {Math.round((out.duration ?? 0) / 1000)}s</span></p>
        {/* Turns recorded before the API learned to filter this still hold raw source in their
            summary, and no migration can rewrite what a model said. Drop it at the point of
            display: the step list above already says which files changed. */}
        {out.summary && !looksLikeCode(out.summary) && (
          <div className="text-[12.5px] text-fg-mid max-h-40 overflow-y-auto"><MessageResponse>{out.summary}</MessageResponse></div>
        )}
        {out.previewUrl && <p className="text-[11.5px] text-fg-dim mt-1">{t('chat.ui.previewSwitched', 'The preview on the right now shows the latest version')}</p>}
      </div>
    )
  return null
}


function summarize(t: T, part: ToolUIPart): string {
  const out = part.output as any
  const n = (k: string, en: string, v: number) => t(k, en).replace('{n}', String(v))
  const error = t('chat.sum.error', 'Error')
  if (part.state !== 'output-available' || !out) return part.state === 'output-error' ? error : part.type === 'tool-edit_app' ? t('chat.sum.writing', 'Writing code, usually two to five minutes') : ''
  if (out.error) return `${error}: ${String(out.error).slice(0, 60)}`
  switch (part.type) {
    case 'tool-get_schema': return n('chat.sum.tables', '{n} tables', out.ir?.entities?.length ?? 0)
    case 'tool-query': return out.kind === 'ddl' ? t('chat.sum.schemaChanged', 'Schema changed')
      : out.kind === 'read' ? n('chat.sum.rows', '{n} rows', out.rowCount) : n('chat.sum.rowsWritten', '{n} rows written', out.rowCount)
    // Conversations from before the agent wrote SQL itself.
    case 'tool-propose_schema': return n('chat.sum.changesApplied', '{n} changes applied', out.changes?.length ?? 0)
    case 'tool-load_skill': return out.name ?? ''
    case 'tool-list_app_files': return n('chat.sum.files', '{n} files', out.files?.length ?? 0)
    case 'tool-fetch_reference': return n('chat.sum.files', '{n} files', out.fileCount ?? out.files?.length ?? 0)
    case 'tool-read_reference': return out.path ?? ''
    case 'tool-copy_reference_files': return n('chat.sum.files', '{n} files', out.fileCount ?? out.files?.length ?? 0)
    case 'tool-search_app_files': return n('chat.sum.matches', '{n} matches', out.matches?.length ?? 0)
    case 'tool-read_app_files': case 'tool-edit_app_files': {
      const failures = out.files?.filter((file: any) => file.error || file.ok === false).length ?? 0
      const checkFailed = out.checks?.some((check: any) => check.ok === false)
      return n('chat.sum.files', '{n} files', out.files?.length ?? 0)
        + (failures ? ` · ${n('chat.sum.failedFiles', '{n} failed', failures)}` : '')
        + (checkFailed ? ` · ${t('chat.sum.failed', 'Failed')}` : '')
    }
    case 'tool-read_app_file': return out.path ?? ''
    case 'tool-write_app_file': case 'tool-edit_app_file': return out.path ?? ''
    case 'tool-run_app_command': return out.ok === false ? t('chat.sum.failed', 'Failed') : t('chat.sum.passed', 'Passed')
    case 'tool-check_app_preview': return out.ok === undefined ? t('chat.sum.unchecked', 'Could not check')
      : out.ok ? t('chat.sum.noErrors', 'No errors') : n('chat.sum.pageErrors', '{n} errors', out.errors?.length ?? 0)
    case 'tool-edit_app': return out.ok ? n('chat.sum.done', 'Done, {n}s', Math.round((out.duration ?? 0) / 1000)) : `${error}: ${String(out.summary ?? '').slice(0, 80) || t('chat.sum.buildIncomplete', 'The build did not finish')}`
  }
  return ''
}

/**
 * Long text with its middle folded away, the way a diff viewer does it.
 *
 * The old behaviour was `.slice(0, 4000)` — the output simply stopped, with nothing to say that
 * it had, and no way to see the rest. Head and tail are the parts anyone reads first; the count
 * in between is what tells you whether opening it is worth the scroll.
 */
function FoldedText({ text, head = 14, tail = 6 }: { text: string; head?: number; tail?: number }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const lines = text.split('\n')
  const hidden = lines.length - head - tail
  if (open || hidden <= 2)
    return <pre className="text-[11.5px] font-mono whitespace-pre-wrap break-words max-h-96 overflow-auto">{text}</pre>
  return (
    <div className="text-[11.5px] font-mono">
      <pre className="whitespace-pre-wrap break-words">{lines.slice(0, head).join('\n')}</pre>
      <button onClick={() => setOpen(true)}
        className="w-full my-1 py-1 text-center text-[11px] text-fg-dim hover:text-fg-mid cursor-pointer
                   rounded-full bg-fg/[0.04] hover:bg-fg/[0.07] font-sans">
        {t('chat.fold.hidden', '{n} lines hidden — click to expand').replace('{n}', String(hidden))}
      </button>
      <pre className="whitespace-pre-wrap break-words">{lines.slice(-tail).join('\n')}</pre>
    </div>
  )
}

function ToolOutputView({ type, input, output }: { type: string; input: any; output: any }) {
  const t = useT()
  if (type === 'tool-query' && output.kind === 'ddl' && typeof input?.sql === 'string') return <FoldedText text={input.sql} />
  if (type === 'tool-query' && Array.isArray(output.rows) && output.rows.length > 0) {
    const cols = Object.keys(output.rows[0])
    return (
      <div className="overflow-x-auto">
        <table className="text-[12px] font-mono">
          <thead><tr>{cols.map((c) => <th key={c} className="text-left px-2 py-1 text-fg-dim font-medium border-b border-edge">{c}</th>)}</tr></thead>
          <tbody>
            {output.rows.slice(0, 20).map((r: any, i: number) => (
              <tr key={i} className="border-b border-edge/60 last:border-0">
                {cols.map((c) => <td key={c} className="px-2 py-1 text-fg-mid whitespace-nowrap max-w-[16rem] truncate">{r[c] == null ? '—' : String(r[c])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {(output.truncated || output.rows.length > 20) && <p className="text-[11px] text-fg-dim mt-1">{t('chat.rows.shown', 'Showing the first {shown} of {total} rows').replace('{shown}', String(Math.min(20, output.rows.length))).replace('{total}', String(output.rowCount))}</p>}
      </div>
    )
  }
  if (type === 'tool-get_schema' && output.ir) {
    return (
      <ul className="text-[12.5px] space-y-1">
        {output.ir.entities.map((e: any) => (
          <li key={e.id}><span className="text-fg">{e.name}</span> <span className="font-mono text-fg-dim">{e.dbName}</span>: <span className="text-fg-mid">{e.fields.map((f: any) => f.name).join(', ')}</span></li>
        ))}
      </ul>
    )
  }
  if (type === 'tool-sketch_app' && Array.isArray(input?.pages)) return (
    <ul className="text-[12.5px] space-y-1">
      {input.pages.map((page: any, i: number) => <li key={i}><span className="text-fg">{page.title}</span> <span className="font-mono text-fg-dim">{page.file}</span></li>)}
    </ul>
  )
  if (type === 'tool-load_skill' && output.instructions) return <MessageResponse>{output.instructions}</MessageResponse>
  if (type === 'tool-edit_app' && output.summary) return <MessageResponse>{output.summary}</MessageResponse>
  if (type === 'tool-read_app_files' && Array.isArray(output.files)) return (
    <div className="space-y-3">{output.files.map((file: any, index: number) => (
      <div key={index}><p className="text-xs font-mono mb-1">{file.path}</p>
        {file.error ? <p className="text-warn">{file.error}</p> : <FoldedText text={file.content ?? ''} />}
        {file.next && <p className="text-xs text-fg-dim">{t('chat.read.continuation', 'More content from line {line}, column {column}').replace('{line}', String(file.next.startLine)).replace('{column}', String(file.next.startColumn))}</p>}
      </div>
    ))}</div>
  )
  if (type === 'tool-read_app_file' && typeof output.content === 'string') return <>
    <FoldedText text={output.content} />
    {output.next && <p className="text-xs text-fg-dim">{t('chat.read.continuation', 'More content from line {line}, column {column}').replace('{line}', String(output.next.startLine)).replace('{column}', String(output.next.startColumn))}</p>}
  </>
  if (type === 'tool-read_reference' && output.content) return <FoldedText text={output.content} />
  return <FoldedText text={JSON.stringify(output, null, 2)} />
}

/** Show `@[path]` tokens in user messages as the same chips the editor uses. */
function withChips(text: string) {
  const out: React.ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(/@\[([^\]]+)\]/g)) {
    if (m.index! > last) out.push(text.slice(last, m.index))
    out.push(<span key={m.index} className="file-chip" title={m[1]}>{m[1].split('/').pop()}</span>)
    last = m.index! + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}


/** True while the saved transcript ends on a tool call that never got its result. */
function hasOpenRun(chat: UIMessage[] | undefined): boolean {
  const last = chat?.[chat.length - 1]
  if (!last || last.role !== 'assistant') return false
  return last.parts.some((p) => isToolUIPart(p) && p.state !== 'output-available' && p.state !== 'output-error')
}

const textOf = (m: UIMessage) => m.parts.filter((p) => p.type === 'text').map((p: any) => p.text).join('\n').trim()

/** What the server says this turn cost. Attached to the finished message, so it survives a reload. */
type TurnMeta = { computer?: boolean; credits?: number; ms?: number; byok?: boolean; tier?: string; model?: string; inTokens?: number; outTokens?: number; at?: number; requests?: number; cachedTokens?: number; modelCredits?: number; containerCredits?: number; unmeasuredRequests?: number; usageSummaryUnavailable?: boolean }

/**
 * A clock that ticks while something is running. Rendered only for live work: a reloaded
 * transcript knows what a finished turn cost and how long it took, but not when a step began.
 */
function Elapsed({ since }: { since?: number }) {
  const [ms, setMs] = useState(0)
  // The start is taken in the effect, not in render: reading the clock while rendering is reading
  // something that changes on its own, and React is entitled to render twice.
  useEffect(() => {
    const from = since || Date.now()
    const tick = () => setMs(Date.now() - from)
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [since])
  return <span className="shrink-0 font-sans text-[12px] text-fg-dim/80 tabular-nums">{took(Math.max(0, ms))}</span>
}

/** `14:05` — the reader's own clock, no seconds, no date: a transcript is read within the day. */
function clockOf(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Seconds under a minute, m+s above it — a turn is rarely long enough to want anything else. */
function took(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

/** Copy and edit, just under one's own message. A reply's live in its foot instead. */
function MessageActions({ message, disabled, onCopy, onEdit }: {
  message: UIMessage; disabled: boolean
  onCopy: () => void; onEdit?: () => void
}) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  if (!textOf(message)) return null
  return (
    // In the gap under the message, which is exactly this tall: over the bubble it hid the last words.
    <div className="absolute right-1 top-full z-10 flex items-center gap-0.5
                    opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity">
      <IconBtn title={copied ? t('chat.copied', 'Copied') : t('chat.copy', 'Copy')} onClick={() => { onCopy(); setCopied(true); setTimeout(() => setCopied(false), 1200) }}>
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </IconBtn>
      {onEdit && <IconBtn title={t('chat.edit', 'Edit and resend')} onClick={onEdit} disabled={disabled}><Pencil className="size-3.5" /></IconBtn>}
    </div>
  )
}
function IconBtn({ title, onClick, disabled, children }: { title: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} disabled={disabled}
      className="size-6 shrink-0 grid place-items-center rounded-full text-fg-dim hover:text-fg hover:bg-fg/[0.06] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">
      {children}
    </button>
  )
}

/** Skills the agent can draw on; picking one states the intent in the prompt. */

const borisTool = (t: T, tool: string): string => {
  switch (tool) {
    case 'read': return t('chat.boris.read', 'Read file')
    case 'edit': return t('chat.boris.edit', 'Edit file')
    case 'write': return t('chat.boris.write', 'Write file')
    case 'bash': return t('chat.boris.bash', 'Run command')
    case 'list': return t('chat.boris.list', 'List directory')
    case 'glob': return t('chat.boris.glob', 'Find files')
    case 'grep': return t('chat.boris.grep', 'Search code')
    case 'multiedit': return t('chat.boris.multiedit', 'Batch edit')
  }
  return tool
}
/** Every kind of step gets a face, so a column of them reads as actions rather than as ticks. */
const BORIS_ICON: Record<string, typeof Database> = {
  read: FileCode, edit: FilePen, write: FilePen, multiedit: FilePen, bash: Terminal,
  list: FolderTree, glob: Search, grep: Search,
}
/**
 * Reveal `target` a character at a time instead of in whole polls.
 *
 * The raw text lands in big silent jumps — the screen sits still, then a paragraph appears.
 * Draining the backlog smoothly over the incremental stream makes the same data read as a stream. The
 * rate is proportional to what is outstanding, so it always catches up rather than falling further
 * behind on a fast build; a shrinking target (a new file) resets rather than rewinding through the
 * old one. The divisor keeps a burst of activity readable while catching up quickly.
 */
function useTypewriter(target: string): string {
  const [n, setN] = useState(0)
  const nRef = useRef(0); nRef.current = n
  useEffect(() => { if (target.length < nRef.current) setN(target.length) }, [target])
  useEffect(() => {
    if (n >= target.length) return
    const id = setInterval(() => {
      const behind = target.length - nRef.current
      if (behind <= 0) return
      setN((v) => Math.min(target.length, v + Math.max(2, Math.ceil(behind / 50))))
    }, 34)
    return () => clearInterval(id)
  }, [target, n >= target.length])
  return target.slice(0, n)
}

/** The app a build is running for, and who else wants to know which files it has got to. */
type LiveBuild = { projectId: string; appId: string; onSteps?: (steps: FileStep[], typing?: string) => void }

/** Live view of the Boris turn: what it is editing right now, with the code streaming in. */
function BorisPanel({ projectId, appId, onSteps, onFocus }: LiveBuild & { onFocus?: (pane: Pane, file?: string) => void }) {
  const t = useT()
  const [a, setA] = useState<{ steps: { id?: string; tool: string; path?: string; status: string; detail?: string }[]; text: string; code: string; codePath?: string } | null>(null)
  const codeRef = useRef<HTMLPreElement>(null)
  useSse({
    url: `/api/events?scope=build&projectId=${encodeURIComponent(projectId)}&appId=${encodeURIComponent(appId)}`,
    onActivity: (activity) => { setA(activity); onSteps?.(activity.steps ?? [], activity.codePath) },
    onSnapshot: (snapshot) => {
      if (!snapshot?.progress) return
      setA((current) => ({
        running: true,
        text: snapshot.progress.text ?? current?.text ?? '',
        code: current?.code ?? '', codePath: current?.codePath,
        steps: (snapshot.progress.steps ?? []).map((step: any, index: number) => ({ id: `${step.tool}-${index}`, tool: step.tool, status: step.done ? 'done' : 'running' })),
      }))
    },
  })
  const shown = useTypewriter((a?.code ?? '').slice(-2400))
  useEffect(() => { const el = codeRef.current; if (el) el.scrollTop = el.scrollHeight }, [shown])
  const steps = a?.steps ?? []
  // Nothing to show is not the same as a space to show nothing in. Until the agent has done
  // something, this renders no element at all — an expanded step with an empty body under it reads
  // as a thing that failed to load, which is the opposite of what an open step is for.
  //
  // No header of its own either: the turn above is already signed, and a second name with a second
  // clock counting the same seconds is what this panel kept being confused with.
  if (steps.length === 0 && !a?.code) return null
  const done = steps.filter((st) => st.status !== 'running').length
  const writing = steps.some((st) => st.status === 'running')
  // One rule down the left joins the steps and the code to the step they belong to: they are
  // its working, not two things that happen to sit under it.
  return (
    <div className="w-full mt-1.5 pl-5.5 animate-in fade-in duration-300">
      <div className="pl-3.5 border-l border-edge space-y-2">
        {steps.length > 0 && (
          <Fold title={t('chat.boris.steps', 'Steps · {done}/{total}').replace('{done}', String(done)).replace('{total}', String(steps.length))} defaultOpen>
            <div className="-ml-2 max-h-56 overflow-y-auto">
              {steps.map((st, i) => {
                const Icon = BORIS_ICON[st.tool] ?? Database
                const name = st.path ?? borisTool(t, st.tool)
                return (
                  <button key={st.id ?? `${st.tool}-${i}`} onClick={() => st.path && onFocus?.('code', st.path)}
                    className="group/file flex min-h-6 w-full min-w-0 items-center gap-2 rounded-full px-2 text-left text-[12px] cursor-pointer hover:bg-fg/[0.06] focus-visible:-outline-offset-2">
                    {st.status === 'running'
                      ? <Spinner className="size-3.5 text-fg" strokeWidth={1.75} />
                      : <Icon className={`size-3.5 shrink-0 ${st.status === 'failed' ? 'text-warn' : 'text-fg-dim'}`} strokeWidth={1.75} />}
                    <span className="truncate text-fg-mid group-hover/file:text-fg">{name}</span>
                    {/* A shell step's name is the command it ran; a file step's is the file. */}
                    {st.detail && !st.path && <span className="truncate font-mono text-[11px] text-fg-dim">{st.detail}</span>}
                  </button>
                )
              })}
            </div>
          </Fold>
        )}
        {a?.code && (
          <Fold title={a.codePath ? `${writing ? t('chat.boris.writing', 'Writing') : t('chat.boris.wrote', 'Wrote')} ${a.codePath}` : t('chat.boris.code', 'Code')} mono defaultOpen>
            <pre ref={codeRef} className="max-h-44 overflow-y-auto text-[11px] leading-[1.5] font-mono text-fg-dim whitespace-pre-wrap break-words">
              {shown}
              {writing && <span className="inline-block w-[6px] h-[11px] -mb-[1px] ml-px bg-fg/70 animate-pulse" />}
            </pre>
          </Fold>
        )}
      </div>
    </div>
  )
}

/** A titled section that closes to its title. Open by default where the content is the point. */
function Fold({ title, mono, defaultOpen, children }: { title: string; mono?: boolean; defaultOpen?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(!!defaultOpen)
  return (
    <div>
      <button onClick={() => setOpen((v) => !v)} className="flex items-center gap-1.5 w-full text-left cursor-pointer group/fold">
        <ChevronDown className={`size-3 shrink-0 text-fg-dim transition-transform ${open ? '' : '-rotate-90'}`} />
        <span className={`truncate text-[11px] text-fg-dim group-hover/fold:text-fg-mid ${mono ? 'font-mono' : ''}`}>{title}</span>
      </button>
      {open && <div className="mt-1 pl-4.5">{children}</div>}
    </div>
  )
}

/** The chat transport surfaces the response body as the error message; read the gate out of it. */
const outOfCredits = (e: Error) => chatErrorKind(e) === 'credits'
/** Too many builds at once. Temporary and nobody's fault, so it reads as a queue, not a failure. */
const tooBusy = (e: Error) => /"error":"busy"|\bbusy\b/.test(e.message)
/** The server is being replaced and would not start a turn it could not finish. */
const restarting = (e: Error) => /"error":"restarting"/.test(e.message)
/** A turn given to the user's own computer that it could not take, or did not finish. */
function computerError(t: T, message: string): string | null {
  switch (computerErrorKind(message)) {
    case 'offline': return t('chat.computer.offline', 'Your computer is offline, so this message was not answered. Start the connector on it again, or choose a cloud model below.')
    case 'lost': return t('chat.computer.lost', 'The connection to your computer was lost. What was already done is kept; send a message to go on.')
    case 'timeout': return t('chat.computer.timeout', 'This turn took too long and was stopped. What was already done is kept; send a message to go on.')
    default: return null
  }
}


/** Fires once when the paywall is shown; the rate of this is the clearest pricing signal we get. */
function OutOfCreditsSignal() {
  useEffect(() => { track('out_of_credits') }, [])
  return null
}
