import type { JobNotice } from '@lovbase/api'

type T = (key: string, fallback: string) => string

/** What the page under the notifications is showing, when that page is a project. */
export type NoticePlace = { projectId: string; appId?: string; chatOpen?: boolean }

/**
 * Whether the page already shows this result where it happened: the chat carries the outcome of its
 * own turns, and the publish control that of its own app. Saying it again would only cover the work.
 */
export function noticeShownHere(notice: JobNotice, here?: NoticePlace) {
  if (here?.projectId !== notice.projectId) return false
  return notice.operation === 'publish' ? here.appId === notice.appId : !!here.chatOpen
}

/** Older results wait in the inbox instead of being announced on the next visit. */
export function noticeIsRecent(notice: JobNotice) {
  return Date.now() - new Date(notice.finishedAt).getTime() <= 10 * 60_000
}

/** Where a notice leads. A failed turn is explained, and sent again, in the chat. */
export function noticeOpensChat(notice: JobNotice) {
  return notice.kind === 'failed' && notice.operation !== 'publish'
}

/** A project's first app usually carries the project's name; say it once. */
export function noticeSubject(notice: JobNotice) {
  return notice.projectName === notice.appName ? notice.appName : `${notice.projectName} · ${notice.appName}`
}

export function noticeTitle(t: T, notice: JobNotice) {
  if (notice.kind === 'completed') return notice.operation === 'publish'
    ? t('notifications.published', 'App published') : t('notifications.completed', 'App generation completed')
  if (notice.operation === 'publish') return t('notifications.publishFailed', 'Publishing failed')
  if (notice.operation) return t('notifications.previewFailed', 'The preview could not be built')
  if (notice.reason === 'credits') return t('notifications.creditsTitle', 'Stopped: usage ran out')
  return t('notifications.failed', 'The last message was not finished')
}

/** What happened and what to do about it, for a failure. */
export function noticeHint(t: T, notice: JobNotice) {
  if (notice.kind === 'completed') return null
  switch (notice.reason) {
    case 'credits': return t('notifications.reason.credits', 'This workspace has no usage left. The chat shows how to continue.')
    case 'computer_offline': return t('notifications.reason.computerOffline', 'Your computer is offline. Start the connector on it again, or choose a cloud model.')
    case 'computer_lost': return t('notifications.reason.computerLost', 'The connection to your computer was lost. Send a message to go on.')
    case 'computer_timeout': return t('notifications.reason.computerTimeout', 'It took too long and was stopped. Send a message to go on.')
    case 'no_model': return t('notifications.reason.noModel', 'No model is configured. Add one in Settings.')
  }
  if (notice.operation === 'publish') return t('notifications.reason.publish', 'This version did not go live. Open the app and publish again.')
  return notice.reason === 'interrupted'
    ? t('notifications.reason.interrupted', 'It was interrupted partway. Open the chat to try again.')
    : t('notifications.reason.other', 'Something went wrong while it was running. Open the chat to try again.')
}

const ENABLED_KEY = 'lovbase-build-notifications'
const memoryClaims = new Set<string>()

export function desktopNotificationsEnabled() {
  try { return localStorage.getItem(ENABLED_KEY) === 'on' } catch { return false }
}

export function setDesktopNotificationsEnabled(enabled: boolean) {
  try { localStorage.setItem(ENABLED_KEY, enabled ? 'on' : 'off') } catch { /* Permission still controls delivery. */ }
}

/** One browser alert per job, including across polling retries, navigation and multiple tabs. */
export function claimBuildNotification(user: string, jobId: string) {
  const key = `lovbase-build-alerts:${user}`
  const memoryKey = `${key}:${jobId}`
  if (memoryClaims.has(memoryKey)) return false
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || '[]')
    const ids = Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string') : []
    if (ids.includes(jobId)) return false
    localStorage.setItem(key, JSON.stringify([...ids, jobId].slice(-200)))
  } catch { /* Disabled storage must not break in-app reminders. */ }
  memoryClaims.add(memoryKey)
  if (memoryClaims.size > 500) memoryClaims.delete(memoryClaims.values().next().value!)
  return true
}

export function buildNotificationUrl(projectId: string, appId: string) {
  return `/projects/${encodeURIComponent(projectId)}?app=${encodeURIComponent(appId)}`
}

export async function showBuildNotification(title: string, body: string, jobId: string, url: string) {
  if (!desktopNotificationsEnabled() || !('Notification' in window) || Notification.permission !== 'granted') return
  try {
    // showNotification also supports installed mobile PWAs, where the constructor can throw.
    const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined
    if (registration?.active) {
      await registration.showNotification(title, { body, tag: `lovbase-${jobId}`, icon: '/icons/icon-192.png', data: { url } })
      return
    }
    const notification = new Notification(title, { body, tag: `lovbase-${jobId}` })
    notification.addEventListener('click', () => { window.focus(); window.location.assign(url); notification.close() }, { once: true })
  } catch { /* The in-app inbox remains available if browser/OS delivery fails. */ }
}
