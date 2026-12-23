import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('public fetch survives real socket cancellation in the Node production runtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lovbase-public-fetch-'))
  try {
    const built = await Bun.build({
      entrypoints: [new URL('../src/common/public-fetch.ts', import.meta.url).pathname],
      outdir: dir, target: 'node', naming: 'public-fetch.mjs',
    })
    expect(built.success).toBe(true)
    const child = Bun.spawn([process.env.TEST_NODE ?? 'node', '--test', new URL('./fixtures/public-fetch-node.mjs', import.meta.url).pathname], {
      env: { ...process.env, PUBLIC_FETCH_MODULE: join(dir, 'public-fetch.mjs') }, stdout: 'pipe', stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect({ code, diagnostics: code ? stdout + stderr : '' }).toEqual({ code: 0, diagnostics: '' })
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 15_000)
