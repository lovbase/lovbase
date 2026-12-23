import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { request } from 'node:https'
import { isPublicAddress, publicFetch, resolvePublicUrl, safePublicUrl } from '../src/common/public-fetch'

function fixture(status: number, body = '', headers: Record<string, string> = {}) {
  let options: any
  let closed = false
  const mockRequest = ((_url: URL, opts: any, callback: Function) => {
    options = opts
    const outgoing = new EventEmitter() as any
    outgoing.end = () => {
      const incoming = Object.assign(Readable.from([Buffer.from(body)]), { statusCode: status, headers })
      incoming.on('close', () => { closed = true })
      callback(incoming)
    }
    return outgoing
  }) as unknown as typeof request
  const dependencies = { request: mockRequest, resolve: async (url: string) => ({ url: safePublicUrl(url), address: { address: '93.184.215.14', family: 4 } }) }
  return { fetch: publicFetch(1000, 32, dependencies), options: () => options, closed: () => closed }
}

describe('public fetch', () => {
  test('pins the validated DNS answer, including all-address lookup, and preserves explicit authentication', async () => {
    const f = fixture(200, '{"ok":true}', { 'content-type': 'application/json' })
    const response = await f.fetch('https://api.example.com', { method: 'POST', headers: { authorization: 'Bearer test-only' }, body: '{}' })
    expect(await response.json()).toEqual({ ok: true })
    const options = f.options()
    expect(options.headers.authorization).toBe('Bearer test-only')
    expect(options.agent).toBe(false)
    let single: unknown[], all: unknown[]
    options.lookup('api.example.com', {}, (...args: unknown[]) => { single = args })
    options.lookup('api.example.com', { all: true }, (...args: unknown[]) => { all = args })
    expect(single!).toEqual([null, '93.184.215.14', 4])
    expect(all!).toEqual([null, [{ address: '93.184.215.14', family: 4 }]])
  })

  test('rejects redirects before consuming a response, including same-origin redirects', async () => {
    for (const location of ['https://127.0.0.1/private', 'https://api.example.com/other']) {
      const f = fixture(302, '', { location })
      await expect(f.fetch('https://api.example.com')).rejects.toThrow('Redirects are not allowed')
    }
  })

  test('bounds streamed results and closes the source', async () => {
    const f = fixture(200, 'x'.repeat(100))
    const response = await f.fetch('https://api.example.com')
    await expect(response.text()).rejects.toThrow('too large')
    expect(f.closed()).toBe(true)
  })

  test('blocks non-public address families and aborted DNS operations', async () => {
    for (const address of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '100.64.0.1', '192.168.1.1', '::1', '::ffff:7f00:1', 'fd00::1',
      '2001:db8::1', '2001:0db8::1', '2001::1', '2001:0000::1', '2001:0002::1', '2002:7f00:1::', '3fff::1']) expect(isPublicAddress(address)).toBe(false)
    expect(isPublicAddress('8.8.8.8')).toBe(true)
    expect(isPublicAddress('2001:4860:4860::8888')).toBe(true)
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true)
    const controller = new AbortController(); controller.abort()
    await expect(resolvePublicUrl('https://api.example.com', controller.signal)).rejects.toThrow()
  })
})
