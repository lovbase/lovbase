# Porting the platform's SQL from Postgres to SQLite

Lovbase's own tables now live in one SQLite database: a file under `DATA_DIR` locally
(`.data/platform.sqlite`), the `PlatformDb` Durable Object on Cloudflare. Services keep their
`pg`-shaped code (`pool.query`, `pool.connect()` + `BEGIN`/`COMMIT`/`ROLLBACK` + `release()`);
only the SQL and the values change. Design: `core/src/platformdb/` (facade, one-transaction-at-a-
time server, undo log), `api/src/database/pool.provider.ts`, helpers in `api/src/database/sql.ts`.

There is no data to migrate: the schema is written fresh, with no `ALTER … IF NOT EXISTS`,
backfills or renames of old rows.

## Types

| Postgres | SQLite (declare as) | Stored / returned as | Read back with |
|---|---|---|---|
| `text`, `varchar` | `TEXT` | string | — |
| `integer`, `bigint`, `smallint` | `INTEGER` | number | — |
| `numeric`, `double precision`, `real` | `REAL` | number | (pg returned numeric as *string*: drop `Number(...)` only if harmless) |
| `boolean` | `INTEGER` (0/1) with `CHECK (x IN (0,1))` optional | 0/1 | `bool(v)` where code tests `=== true` / sends it to the client |
| `timestamptz` | `TEXT` | ISO `2026-01-02T03:04:05.678Z` | `date(v)` where code used a `Date` |
| `jsonb`, `json` | `TEXT` | JSON text | `json(v)`; write by binding the object (params are JSON-stringified automatically) |
| `uuid` | `TEXT` | — | — |
| arrays (`text[]`) | `TEXT` (JSON array) | — | `json(v)` |

Params: `$1, $2` keep working (bound as SQLite `?`). `Date` → ISO string, `boolean` → 1/0,
objects/arrays → JSON text, `undefined` → NULL.

Timestamps must all have the same text shape or comparisons break: use `NOW` / `nowPlus('+1 hour')`
from `database/sql.ts` in SQL, or bind `new Date().toISOString()` / `isoIn(ms)`. Never
`datetime('now')` (different shape) or `CURRENT_TIMESTAMP`.

Column defaults: `created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`.

## Statements

| Postgres | SQLite |
|---|---|
| `public.lb_x` | `lb_x` (no schema prefix) |
| `now()` | `${NOW}` or a bound ISO param |
| `now() + interval '1 hour'`, `$1::interval` | `${nowPlus('+1 hour')}` or a bound `isoIn(ms)` |
| `count(*)::int`, `x::text`, `x::jsonb`, `$1::bigint` | drop the cast, or `CAST(x AS INTEGER)` |
| `FOR UPDATE`, `FOR UPDATE SKIP LOCKED`, `FOR SHARE` | remove — transactions are serialized (one at a time), so a read inside one is already exclusive |
| `pg_advisory_xact_lock(...)` | remove (same reason) |
| `= ANY($1)` with an array | `IN ${inJson(1)}` (bind the array) |
| `ILIKE` | `LIKE` (case-insensitive for ASCII) or `lower(a) LIKE lower($1)` |
| `greatest(a,b)` / `least(a,b)` | `max(a,b)` / `min(a,b)` |
| `coalesce`, `nullif`, `CASE`, `RETURNING`, `ON CONFLICT (…) DO UPDATE SET x = EXCLUDED.x`, `ON CONFLICT DO NOTHING`, `UPDATE … FROM`, partial indexes | same |
| `DELETE … USING` | `DELETE … WHERE id IN (SELECT …)` |
| `jsonb_build_object` / `json_build_object` | `json_object` |
| `jsonb_agg(x)` / `array_agg` | `json_group_array(x)` (returns text → `json()`) |
| `jsonb_array_elements(x)` / `unnest` | `json_each(x)` (`value` column) |
| `a ->> 'k'`, `a -> 'k'` | same (SQLite 3.38+); `a #>> '{x,y}'` → `a ->> '$.x.y'` |
| `a || b` on jsonb, `jsonb_set` | `json_patch(a,b)`, `json_set(a,'$.k',v)` |
| `a @> '{"k":1}'` | `a ->> 'k' = 1` |
| `extract(epoch from t)` | `unixepoch(t)` (seconds; fractional: `unixepoch(t,'subsec')`) |
| `date_trunc('day', t)` | `strftime('%Y-%m-%dT00:00:00.000Z', t)` |
| `gen_random_uuid()` | bind `crypto.randomUUID()` |
| `octet_length(x)` | `length(CAST(x AS BLOB))` |
| `string_agg(x, ',')` | `group_concat(x, ',')` |
| `IS DISTINCT FROM` | `IS NOT` |
| `$1::text IS NULL OR …` | `$1 IS NULL OR …` |
| `LISTEN`/`NOTIFY`/`pg_notify` | `EventsService` (runtime, not SQL) |
| several statements in one string | one statement per `query` call |
| `SAVEPOINT` | not supported: restructure |
| `SET LOCAL …`, `pg_terminate_backend`, roles | gone |

Errors keep Postgres' SQLSTATE in `err.code` for constraint failures (`23505` unique, `23503`
foreign key, `23502` not null, `23514` check).

## Transactions

`pool.connect()` → `BEGIN` … `COMMIT`/`ROLLBACK` → `release()` works as before. The platform
database runs one transaction at a time (others wait); a transaction idle for 30 s is rolled back.
So: keep transactions short, never await a network call (Stripe, model, sandbox) while one is
open, and do not open a second transaction from inside one (it would wait for itself).
`pool.query()` outside a transaction waits for any open transaction to finish.

## Changing the schema

`SchemaService` fingerprints its statements. The first request after a change sends them all to the
database in one call (`pool.migrate`), which runs them there without interruption, so every
statement must be safe to run again. While a deployment rolls out, the previous version may still
apply its own list: only add tables and columns, never rename or drop one it reads.

In a Worker, never keep a promise that does I/O where another request can await it: it belongs to
the request that started it, and never settles if that visitor leaves. Keep the result instead.

## Types in code

Replace `import type pg from 'pg'` with
`import type { Pool, PoolClient, Queryable } from '<rel>/database/pool.provider'`
(`pg.Pool` → `Pool`, `pg.PoolClient` → `PoolClient`, `Pick<pg.PoolClient,'query'>` → `Queryable`).
`r.rows[0]` is untyped (`any`) as before.

## Tests

No Postgres, no PGlite: `const pool = localPool(':memory:')` (`@lovbase/core/platformdb/local`),
then `await new SchemaService(pool).ready()`. Tests that were skipped without a
`*_TEST_DATABASE_URL` now always run — drop that gate.
