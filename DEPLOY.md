# Deploying lovbase

For Stripe production payments see [Stripe Live cutover](docs/stripe-live.md). Set `STRIPE_MODE=disabled` explicitly until account, migration and deployment verification pass.

Lovbase runs in one place: two Workers on Cloudflare. There is no self-hosted deployment; local
development runs the same code against SQLite files (see the end of this page).

| | Production | Local development |
|---|---|---|
| Web app + API + jobs | `lovbase` Worker (`app/wrangler.jsonc`) | `bun run dev` (Vite dev server) |
| Lovbase's database, project databases | SQLite Durable Objects in the sandbox Worker (`DATA=cloudflare`) | SQLite files under `.data/` (`DATA=local`) |
| Jobs, maintenance | Cloudflare Workflow and Queue `lovbase-jobs`, Cron Triggers | In-process calls and timers |
| Run recordings, browser events | `RunStream` / `EventsHub` Durable Objects | Memory |
| Attachments | Cloudflare R2 | MinIO (`docker-compose.yml`), optional |
| Sandbox | `lovbase-sandbox` Worker + Containers | `bun run runner` (Docker) or `wrangler dev` |
| Published apps | R2, via the sandbox Worker | only with the sandbox Worker |

Object storage is reached over the S3 API either way, so R2 and MinIO are interchangeable to the
application — the only difference is `S3_ENDPOINT`. There is no Postgres, no Redis and no separate
worker process. Production refuses to start with `DATA=local`.

## Hosted: two Workers on Cloudflare

### What goes where

- **`lovbase-sandbox`** (`sandbox/wrangler.jsonc`) — the Sandbox containers that build and run
  generated apps, the Durable Objects that hold all data (`PlatformDb`: Lovbase's own tables,
  one object; `ProjectDb`: one per project) and the runtime objects (`RunStream`: one per agent run;
  `EventsHub`: the "something changed" fan-out). It answers on the user-content domain
  (`lovbase.app` and `*.lovbase.app`): previews, published apps, and the token-protected internal API
  the app calls at `SANDBOX_URL`.
- **`lovbase`** (`app/wrangler.jsonc`) — the web app (TanStack Start SSR + static assets) and the API
  (`api/src/worker-entry.ts`) in one Worker, built by `vite build` with `@cloudflare/vite-plugin`. It
  binds the four Durable Objects above by `script_name: "lovbase-sandbox"`, runs jobs in the
  Workflow `lovbase-jobs` (binding `JOB_RUNS`), uses the Queue of the same name for reminders (binding
  `JOBS`), and runs maintenance on Cron Triggers. Its `placement` region (`aws:us-west-2`) runs requests
  next to the Durable Objects rather than next to each visitor; static assets are still served near the
  visitor. The `cf-placement` response header says where a request ran: `remote-…` is right, `local-…`
  is not.

The flags `nodejs_compat` and `nodejs_compat_populate_process_env` are set on the app Worker, so its
vars and secrets arrive as `process.env` — the API reads its configuration exactly as it does in Node.

### Prerequisites

- A Cloudflare account on the **Workers Paid** plan (Containers, Queues).
- Both domains as zones in that account: the product domain (`lovbase.dev`) and the user-content
  domain (`lovbase.app`). Untrusted generated code lives on the second, so it can never reach the
  product's origin.
- R2 buckets: `lovbase-apps` (bound as `APPS` in `sandbox/wrangler.jsonc`) and an attachments
  bucket (`S3_BUCKET`), plus an R2 API token with **Object Read & Write scoped to those buckets**
  for the S3 credentials below.
- Docker running wherever `wrangler deploy` runs for the sandbox: it builds and pushes the
  container image.
- An API token for deploying (`CLOUDFLARE_API_TOKEN`, with `CLOUDFLARE_ACCOUNT_ID`): Workers
  Scripts: Edit, Workers R2 Storage: Edit, Queues: Edit. An R2 S3 credential is not one of these —
  it only signs S3 requests and cannot manage Workers, and the API-token form shown on the R2 page
  fails `/user/tokens/verify` outright.

### Once: the queue

```bash
cd app
bunx wrangler queues create lovbase-jobs
```

The app Worker is both producer and consumer. A message only says "look at the scheduled tasks that
are due". Jobs themselves run in the Workflow `lovbase-jobs`, one instance per job, which `wrangler
deploy` creates; the job row in the platform database is the source of truth.
See [QUEUE-SCHEDULING.md](QUEUE-SCHEDULING.md).

### Secrets

`api/src/config/config.service.ts` is the full list and validates at boot; a missing or malformed
value fails the first request with a message naming it. `NODE_ENV=production` and `DATA=cloudflare`
are already `vars` in `app/wrangler.jsonc`. Everything else is set on the app Worker:

```bash
cd app
bunx wrangler secret put BETTER_AUTH_SECRET     # and so on, one per variable
```

Use secrets even for values that are not secret: `wrangler deploy` replaces the Worker's plain
vars with what the config file says, so a var added in the dashboard is gone at the next deploy.
Secrets persist across deploys.

| Variable | Notes |
|---|---|
| `BETTER_AUTH_SECRET` | `openssl rand -base64 32`. Derives the key that encrypts users' own provider API keys: keep it stable. |
| `BETTER_AUTH_URL` | The app's public URL — the custom domain once there is one. |
| `BETTER_AUTH_TRUSTED_ORIGINS` | Any other hostname the app answers on, comma-separated (e.g. the `*.workers.dev` URL while testing before cutover). Better Auth trusts only `BETTER_AUTH_URL`'s origin, so a second domain fails every sign-in with `Invalid origin` and nothing else says why. |
| `SANDBOX_URL` | `https://lovbase.app` — the sandbox Worker's apex route. Containers are still driven over HTTP; the databases are bound directly. |
| `SANDBOX_INTERNAL_TOKEN` | `openssl rand -base64 32`. The **same value** has to reach the sandbox Worker, where it is called `INTERNAL_TOKEN` — two names for one shared secret (`sandbox/src/index.ts` reads `env.INTERNAL_TOKEN`): `cd sandbox && bunx wrangler secret put INTERNAL_TOKEN`. Setting `SANDBOX_INTERNAL_TOKEN` on the sandbox Worker instead creates a secret nothing reads, and every build then fails with `unauthorized`. |
| `APPS_DOMAIN` | `lovbase.app` |
| `STRIPE_MODE` | Required in production: `disabled`, `test` or `live`. Any mode but `disabled` requires all the `STRIPE_*` values below. |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | The platform default model (any OpenAI-compatible endpoint). Or `ANTHROPIC_API_KEY`. Pro users can BYOK. |
| `S3_ENDPOINT` | `https://<account_id>.r2.cloudflarestorage.com` |
| `S3_BUCKET` | The attachments bucket |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | The R2 token above |
| `S3_REGION` | `auto` (the default) |
| `SANDBOX_BUCKET` | `lovbase-apps`. Read-only from the app, for build snapshots. Empty turns snapshots off. |
| `SANDBOX_S3_ENDPOINT` | Only if that bucket is in another jurisdiction than the attachments bucket (`<account>.eu.r2.…`). R2 answers `NoSuchBucket` on the wrong endpoint, not a permission error. |
| `ADMIN_EMAILS` | Comma-separated; these accounts become admins (`/admin`). |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Social sign-in; a button appears only when both halves are set. Callback: `<BETTER_AUTH_URL>/api/auth/callback/<provider>`. |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Bot check in front of email sign-up and sign-in. Unset means none — wrong for a public deployment. |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | Traffic figures for published apps. Needs **Analytics · Read** — the deploy token does not have it, and without it the analytics pane shows engagement only. |
| `STRIPE_ACCOUNT_ID`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_PRO_YEARLY`, `STRIPE_PRICE_CREDITS_SMALL`, `STRIPE_PRICE_CREDITS_MEDIUM`, `STRIPE_PRICE_CREDITS_LARGE`, `STRIPE_PORTAL_CONFIGURATION` | See [Stripe Live cutover](docs/stripe-live.md). `STRIPE_PRICE_PRO_LEGACY` lists retired Pro prices that still entitle their subscribers. `BILLING_MAINTENANCE=true` pauses billing during a migration. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Optional Web Push; unset keeps the in-app inbox only. |
| `POSTHOG_API_HOST` / `POSTHOG_ASSET_HOST` | Where `/ingest/*` is proxied; default PostHog US. |
| `SANDBOX_SLOT_COUNT` | Container slots the lease queue hands out, default `5`. Keep at or below `max_instances` in `sandbox/wrangler.jsonc` (currently 5). |
| `CONTAINER_WARM_GRACE_SECONDS` | How long a finished turn's container stays warm for the next edit, default `120`. |
| `SANDBOX_LEASE_TTL_SECONDS` / `SANDBOX_LEASE_RENEW_SECONDS` | Lease TTL and renewal cadence, defaults `45` / `10`. |
| `RUN_CHUNKS_TTL_SECONDS` / `RUN_CHUNKS_MAX_BYTES` | Run recordings: default two hours after the run ends, 32 MiB per run (over it, that recording stops; the turn and transcript continue). |
| `WS_RATE_PER_MIN`, `FREE_QUOTA_MB`, `PRO_QUOTA_MB` | Guardrails; defaults `300`, `200`, `5000`. |
| `FREE_MONTHLY_BUDGET_USD` | Provider and container spend allowed across all free accounts per UTC month; default `50`. Past it free work pauses until next month. |

`TURN_WORKER_CONCURRENCY` only applies to local development, where jobs run in the dev server; on
Cloudflare every job starts at once, and `SANDBOX_SLOT_COUNT` is what limits them.
`MAX_ACTIVE_BUILDS` is read but no longer enforced; `SANDBOX_SLOT_COUNT` replaced it.

`BETTER_AUTH_SECRET` and `SANDBOX_INTERNAL_TOKEN` have development defaults so `bun run dev`
needs no setup. Those defaults are in a public repository, so in production the app refuses to
start if any of them is still the default, naming all of them at once rather than one per failed
boot.

`VITE_POSTHOG_KEY`, `VITE_POSTHOG_HOST` and `VITE_GITHUB_URL` (default: this repository) are not secrets: `vite build` inlines
them into the browser bundle, so they must be in the environment of the build (the deploy job reads
them from repository variables). Analytics is off entirely without `VITE_POSTHOG_KEY`.

On the sandbox Worker, the only secret is `INTERNAL_TOKEN`. Its vars are in `sandbox/wrangler.jsonc`:
point `LOVBASE_API_URL` and `LOVBASE_PUBLIC_API_URL` at the app's domain and leave
`SANDBOX_HTTP_PROXY` empty (the local proxy belongs in `sandbox/.dev.vars`).

### Deploy

Order matters: the app Worker binds the sandbox Worker's Durable Objects by script name, so the
sandbox goes first — including whenever it adds an object class or a migration.

```bash
bun install
bun run --cwd sandbox deploy     # wrangler deploy; builds and pushes the container image
bun run --cwd app deploy         # builds api/, then the Worker bundle (vite build), then wrangler deploy
```

Lovbase's tables are created on first use (`CREATE TABLE IF NOT EXISTS`), so there is no migration
step. The deploy workflow does exactly the steps above after the checks pass (see CI below).

Maintenance runs on one Cron Trigger, `* * * * *`: reconcile jobs, reap expired container
leases, run due tasks, billing and usage retries — and, on every fifth minute, the storage
inventory (`WorkerRuntimeService.tick` decides from the scheduled time).

### DNS cutover

Before cutover the app answers on its `*.workers.dev` URL; add that to `BETTER_AUTH_TRUSTED_ORIGINS`
to test sign-in there.

1. Remove the existing DNS records for the product domain that point at the previous host. A
   Worker custom domain will not attach while a conflicting record exists.
2. Add the route to `app/wrangler.jsonc` (`"routes": [{ "pattern": "lovbase.dev", "custom_domain": true }]`)
   and deploy the app Worker. Cloudflare creates the DNS record and certificate.
3. Check that `BETTER_AUTH_URL` is the custom domain, and that OAuth callbacks and the Stripe webhook
   endpoint (`/api/billing/webhook`) use it. If the domain did not
   change, none of those need to.
4. Run `.github/scripts/verify-deploy.sh` with `DEPLOY_URL=https://lovbase.dev`.

Static assets are served by the Worker's asset binding with their own caching, and the API is the
Worker itself, so there is no cache-bypass rule to maintain.

### Rollback

Code: each Worker keeps its previous versions. `bunx wrangler deployments list` and
`bunx wrangler rollback [version-id]`, in `app/` or `sandbox/`, switch back without a build. Roll
back the app first; roll back the sandbox only if the new version broke it, and never past a
version that introduced a Durable Object migration the app now depends on — migrations are not
undone by a rollback. Pausing further deploys is `PRODUCTION_DEPLOY_PAUSED=true` (below).

Data: there are no down-migrations. Tables are normally only added, so an older version runs against
the tables a newer one created. The exception is the move to workspaces (#99), which renamed columns
and made tables again: to go back past it, restore the platform database to a moment before it as
well (below). SQLite-backed Durable Objects keep 30 days of point-in-time
recovery at Cloudflare, which is what project-level undo is built on — and the platform
database's backup.

### Backups (platform database)

`PlatformDb` keeps 30 days of point-in-time history. The sandbox Worker's internal `/platform`
endpoint (Bearer `INTERNAL_TOKEN`) turns that into two operations:

```sh
# The bookmark for a moment (epoch ms; omit `at` for "now"). Write it down before risky work.
curl -sX POST https://<sandbox host>/platform -H "authorization: Bearer $INTERNAL_TOKEN" \
  -d '{"op":"bookmark","at":1764720000000}'
# Back to it. The object restarts to apply it; every write after that moment is gone.
curl -sX POST https://<sandbox host>/platform -H "authorization: Bearer $INTERNAL_TOKEN" \
  -d '{"op":"restore","bookmark":"<bookmark>"}'
```

A restore is itself undoable: take a bookmark of "now" first, and restoring to that returns to
the present. Pause deploys and billing (`BILLING_MAINTENANCE=true`) around one.

### Buckets

Two, with different readers:

- **Attachments** (`S3_BUCKET`) — private. Read through `/api/files/*`, which applies the same
  project check as the rest of the project. Never make it public: the key alone would be enough
  to read anyone's uploads.
- **Published apps** (`lovbase-apps`, bound as `APPS` in `sandbox/wrangler.jsonc`) — read by the
  sandbox Worker through its binding, so this one is not public either.

The app never creates buckets, and its credentials should not be allowed to.

### CI

`.github/workflows/ci.yml` runs the checks (`check.yml`) on pull requests. `deploy.yml` runs the
same checks on master and deploys only if they pass: sandbox Worker, then app Worker, from the same
commit, then `verify-deploy.sh` asks the site for a 200.

Needed in the repository:

- Secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` — the deploy token above.
- Variable `DEPLOY_URL` — the public URL `verify-deploy.sh` checks.
- Variables `VITE_POSTHOG_KEY`, `VITE_POSTHOG_HOST`, `VITE_GITHUB_URL` — optional, build-time.
- Variable `PRODUCTION_DEPLOY_PAUSED=true` holds the deploy job while still running the checks.

Runtime secrets are not in GitHub: they live on the Workers (`wrangler secret put`) and survive deploys.

### Sandbox capacity

`max_instances` in `sandbox/wrangler.jsonc` is a hard cap on concurrent sandboxes and the main
cost control. It is also an availability limit worth understanding: a container that is running
occupies a slot whether or not anyone is using it, and every call that could free one — the
project-destroy route included — needs a slot of its own to run. At the cap, the system cannot
be cleared from the outside; `wrangler containers instances <id>` is the way to see what is
holding them, and leaving it completely untouched for the idle window is the way out.
`SANDBOX_SLOT_COUNT` keeps the app below that cap, so a waiting user sees "waiting for build
capacity" rather than a stall inside Cloudflare.

## Containers on a fixed-price machine

To keep the app on Cloudflare but run the sandbox containers on a fixed-price server instead of
Cloudflare Containers, `docker-compose.runner.yml` runs the Docker runner alone; point `SANDBOX_URL`
at it. The data stays in the Durable Objects, which the app Worker binds directly. Publishing and
cover screenshots need the sandbox Worker, so they are unavailable on the runner.

Sizing is set by the sandbox: each generated app gets its own container, capped at 2 GiB, and an
active one really does use over a gigabyte. The runner sleeps a container after
`SANDBOX_SLEEP_AFTER` (default 5m) of no API calls *and* no network traffic — the second signal
matters because someone watching a preview talks to the container's published port and never
reaches the runner. Idle containers are stopped, not removed, so the project volume survives and
waking one is a start. Budget on concurrent apps rather than total apps: 8 GiB is a reasonable
floor, 4 GiB is tight.

Put gVisor (`runsc`) under Docker before letting anyone else use it. Container isolation alone is
not a boundary you want between tenants.

## Local development

```bash
bun install
bun run dev
```

The databases are SQLite files under `.data/` and jobs run in the same process, so nothing else is
required. Building generated apps needs a sandbox: `bun run runner` (Docker) or
`cd sandbox && bun run dev` (`wrangler dev`, then `SANDBOX_URL=http://localhost:8787`).

`docker compose up -d` is optional: it brings up MinIO for attachments and creates the bucket.
Point `app/.env` at it; `.env.example` has the block to copy. If something already holds port 9000,
`MINIO_PORT=9200 docker compose up -d` and change `S3_ENDPOINT` to match.

Without `S3_*` configured the app still runs — attachments simply stay inline as base64, which is
the behaviour that puts screenshots in the database and re-sends them to the model on every later
turn of the conversation. Fine for a quick local run, not for anything that keeps data.
