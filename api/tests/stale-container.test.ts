import 'reflect-metadata'
import { expect, test } from 'bun:test'
import { ConfigService } from '../src/config/config.service'
import { SandboxService } from '../src/modules/sandbox/sandbox.service'

/** A container that already has an app's files, and saved source that may have moved on without it. */
function fixture({ fresh = false, stale = false, files = [{ path: 'src/App.tsx', content: 'new' }] as { path: string; content: string }[] | null } = {}) {
  const calls: string[] = []
  const sandbox = new SandboxService(ConfigService.of({}), {} as any)
  Object.assign(sandbox, {
    log: { error() {} },
    state: async () => ({ fresh }),
    resetSource: async () => { calls.push('reset') },
    claimLease: async (_: string, generation: number) => { calls.push(`lease ${generation}`) },
    importFiles: async (_: string, sent: unknown[]) => { calls.push(`import ${sent.length}`) },
  })
  ;(sandbox as any).generations.set('a', 7)
  const source = { loadSnapshot: async () => files, containerStale: async () => stale, containerRestored: async () => { calls.push('restored') } }
  return { calls, restore: () => sandbox.restoreIfFresh('a', source) }
}

test('a container keeps its files unless the app was changed on a computer since', async () => {
  const current = fixture()
  expect(await current.restore()).toBe(false)
  expect(current.calls).toEqual([])

  // Emptied first, so that a file deleted on the computer does not live on here; the lease goes with it.
  const stale = fixture({ stale: true })
  expect(await stale.restore()).toBe(true)
  expect(stale.calls).toEqual(['reset', 'lease 7', 'import 1', 'restored'])
})

test('a fresh container is filled as before, when there is anything to fill it with', async () => {
  const fresh = fixture({ fresh: true })
  expect(await fresh.restore()).toBe(true)
  expect(fresh.calls).toEqual(['import 1', 'restored'])
  expect(await fixture({ fresh: true, files: null }).restore()).toBe(false)
})
