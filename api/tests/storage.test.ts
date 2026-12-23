import { storageLimits } from './s3-fixture'
import { beforeAll, describe, expect, test } from 'bun:test'
import { ConfigService } from '../src/config/config.service'
import { StorageService } from '../src/modules/storage/storage.service'
import { chatAttachmentKey as attachmentKey, chatPrefixes, templateCoverKey, thumbKey } from '../src/modules/storage/keys'
import { ensureBucket, testStorage, testConfig } from './s3-fixture'

// These run against a real S3 server when one is pointed at, and skip otherwise, because the thing
// worth testing here is SigV4 against a real implementation — a mock would only assert that the
// code calls the code. MinIO is the stand-in for R2: both speak the same API, which is the whole
// reason one adapter can serve production and local development.
//
//   docker run -d -p 9123:9000 -e MINIO_ROOT_USER=lovbase -e MINIO_ROOT_PASSWORD=lovbase123 \
//     quay.io/minio/minio server /data
//   S3_TEST_ENDPOINT=http://localhost:9123 bun test storage

const endpoint = process.env.S3_TEST_ENDPOINT
const storage = testStorage

describe('attachmentKey', () => {
  test('scope first, then what it is, then whose — so a read rule is a prefix match', () => {
    expect(attachmentKey('p1', 'abc', 'shot.png')).toBe('private/chat/p1/abc.png')
  })

  test('keeps the extension, lowercased, and copes with none', () => {
    expect(attachmentKey('p1', 'abc', 'DATA.CSV')).toBe('private/chat/p1/abc.csv')
    expect(attachmentKey('p1', 'abc')).toBe('private/chat/p1/abc')
    expect(attachmentKey('p1', 'abc', 'no-extension')).toBe('private/chat/p1/abc')
  })

  test('a name that is mostly dots does not become the extension', () => {
    expect(attachmentKey('p1', 'abc', 'archive.tar.gz')).toBe('private/chat/p1/abc.gz')
  })
})

describe('storage is off until it is configured', () => {
  test('no endpoint means disabled, and nothing else has to check three variables', () => {
    expect(new StorageService(ConfigService.of({}),storageLimits).enabled).toBe(false)
    expect(new StorageService(ConfigService.of({ S3_ENDPOINT: 'http://x' }),storageLimits).enabled).toBe(false)
  })

  test('all three present means enabled', () => {
    expect(storage().enabled).toBe(!!endpoint)
  })
})

describe('who an upload is charged to', () => {
  // A template id is not a project id. Looking it up as one failed every cover upload with
  // "Project not found" before a byte was written.
  const owners: string[] = []
  const s = new StorageService(testConfig(), { ...storageLimits, owner: async (id: string) => { owners.push(id); return 'u1' } })
  const scope = (key: string) => (s as unknown as { scope(key: string): Promise<unknown> }).scope(key)

  test("a template cover is nobody's project and is not counted", async () => {
    expect(await scope(templateCoverKey('t1', 'x9', '.png'))).toBeNull()
    expect(owners).toEqual([])
  })

  test("an app's cover is still charged to its project's owner", async () => {
    expect(await scope(thumbKey('p1', 'a1'))).toEqual({ key: 'public/thumb/p1/a1.png', category: 'thumb', workspaceId: 'u1', projectId: 'p1' })
    expect(owners).toEqual(['p1'])
  })
})

describe.skipIf(!endpoint)('against a real S3 server', () => {
  beforeAll(ensureBucket)

  test('round-trips bytes with their content type', async () => {
    const s = storage()
    const key = attachmentKey('p-test', `rt-${Date.now()}`, 'a.png')
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
    await s.put(key, bytes, 'image/png')
    const got = await s.get(key)
    expect(got).not.toBeNull()
    expect([...got!.bytes]).toEqual([...bytes])
    expect(got!.contentType).toBe('image/png')
    await s.delete(key)
  })

  test('a failed storage settlement restores overwritten bytes and releases its reservation', async () => {
    const key = attachmentKey('p-rollback',`settle-${Date.now()}`,'a.txt'), original=storage()
    await original.put(key,new TextEncoder().encode('old'),'text/plain')
    const settlements:boolean[]=[]
    const broken=new StorageService(testConfig(),{...storageLimits,settle:async(_id:string,success:boolean)=>{settlements.push(success);if(success)throw new Error('settlement failed')}} as any)
    await expect(broken.put(key,new TextEncoder().encode('replacement'),'text/plain')).rejects.toThrow('settlement failed')
    expect(new TextDecoder().decode((await original.get(key))!.bytes)).toBe('old')
    expect(settlements).toEqual([true,false])
    await original.delete(key)
  })
  test('a missing object reads as null, so a deleted file cannot break a transcript', async () => {
    expect(await storage().get('projects/p-test/definitely-not-here')).toBeNull()
  })

  test('deleting something already gone is not an error', async () => {
    await storage().delete('projects/p-test/never-existed')
  })

  test('a key with spaces and unicode survives the signature', async () => {
    const s = storage()
    // Deliberately non-ASCII: the point of this test is that a unicode key still signs correctly.
    const key = attachmentKey('p-test', `名前 with spaces ${Date.now()}`, 'x.csv')
    await s.put(key, new TextEncoder().encode('a,b\n1,2\n'), 'text/csv')
    expect(new TextDecoder().decode((await s.get(key))!.bytes)).toBe('a,b\n1,2\n')
    await s.delete(key)
  })

  test('deletePrefix removes a whole project and reports how many', async () => {
    const s = storage()
    const pid = `sweep-${Date.now()}`
    for (const n of ['one.txt', 'two.txt', 'three.txt'])
      await s.put(attachmentKey(pid, n, n), new TextEncoder().encode(n), 'text/plain')
    expect(await s.deletePrefix(chatPrefixes(pid)[0])).toBe(3)
    expect(await s.get(attachmentKey(pid, 'one.txt', 'one.txt'))).toBeNull()
  })
})
