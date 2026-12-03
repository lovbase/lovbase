import { LocalEngine } from '../projectdb/local'
import { createPool, type PlatformBackend, type Pool } from './pool'
import { localTx, PlatformServer } from './server'

/** A server as a backend, in the same process: what the local file and tests use. */
export function serverBackend(server: PlatformServer, close?: () => void): PlatformBackend {
  return {
    begin: (s) => server.begin(s),
    exec: (s, sql, params) => server.exec(s, sql, params),
    commit: async (s) => server.commit(s),
    rollback: async (s) => server.rollback(s),
    close,
  }
}

/**
 * The platform database as a file (development, tests, self-hosting): real transactions, and
 * SQLite's own file locking between processes (the web server and the worker share the file).
 * `:memory:` gives a throwaway database for a test.
 */
export function localPool(file: string): Pool {
  const engine = new LocalEngine(file)
  return createPool(serverBackend(new PlatformServer(engine, localTx(engine)), () => engine.close()))
}
