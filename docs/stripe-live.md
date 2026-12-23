# Stripe Live cutover

Prices: Pro $9/month or $96/year, plus usage past the plan on the same Stripe invoices ([rules](free-pro-entitlements.md#usage-past-the-plan)). Credit packs (1,000/$10, 2,500/$25, 10,000/$100) and Business are no longer sold; the pack prices stay configured because refunds and payments already under way still refer to them. Tax and initiation of money refunds are handled manually; Stripe Tax is not enabled. Refund results automatically reconcile credits and Pro after the refund worker release and webhook event list are deployed; see [refund operations](stripe-refunds.md).

## Changing prices

The catalog is versioned: `STRIPE_CATALOG_VERSION` in `stripe-contract.ts` is part of every price lookup key and pack product, so raising it makes setup create new prices beside the old ones instead of failing on them. Checkout and preflight compare the configured price IDs with `core/src/plans.ts`, so new code with old price IDs refuses every purchase. In order:

1. Run `bun run stripe:setup:live` from the new code to create the new prices. It creates no charges.
2. Set `STRIPE_MODE=disabled`, then expire Checkout Sessions still open at the old prices.
3. Deploy, set the five new `STRIPE_PRICE_*` IDs, and put the previous Pro price IDs in `STRIPE_PRICE_PRO_LEGACY` (comma separated). Without it, existing subscribers stop being recognised as Pro at their next sync.
4. Run `bun run stripe:preflight`, then set `STRIPE_MODE` back.
5. Existing subscriptions keep billing at their old price until each is moved in Stripe. Settings shows the current Pro price, so move them promptly; keep the legacy IDs until none are left.

## Turning on usage billing

Usage billing needs two more webhook events, `invoice.created` and `invoice.voided`. Without the first, the renewal invoice never gets its usage line and each month is billed 72 hours late on an invoice of its own.

1. Deploy, then run `bun run stripe:sync-webhook --apply` with the Live key injected (without `--apply` it only reports), then `bun run stripe:preflight`.
2. Check in Stripe that failed payments are retried and that customers are emailed about failed invoices.
3. In Test mode, let a subscription renew on a [test clock](https://docs.stripe.com/billing/testing/test-clocks) with usage past the plan and check that the renewal invoice has exactly one usage line.
4. Tell existing subscribers: they have no limit set, so nothing is billed until they choose one in Settings.

## Release hold

Repository Actions variable `PRODUCTION_DEPLOY_PAUSED=true` prevents the production deployment job while still running full checks on master. Otherwise the sandbox Worker and then the app Worker deploy serially from one checked commit. Remove the hold only when the operator is ready for cutover. Check existing master runs before dispatching another deployment.

## Private configuration

1. Set `STRIPE_MODE=disabled` explicitly on the app Worker (`wrangler secret put STRIPE_MODE`) before deploying. Disabled mode closes purchase entry points and rejects webhooks.
2. Inject the Live secret key through the platform. Never commit it, put it in build arguments or VITE variables, or paste it in chat/shell history. Local `app/.env` stays Test; `bun run stripe:setup` writes the Test mode and account ID there.
3. Safely read the current account ID from Stripe `/v1/account` and set `STRIPE_ACCOUNT_ID`. In a trusted operator environment run `bun run stripe:setup:live /private/path/live-catalog.json` with `STRIPE_SECRET_KEY`, `STRIPE_ACCOUNT_ID`, `BETTER_AUTH_URL=https://lovbase.dev` injected. It creates no charges. The mode-0600 output must be outside the repository; it contains price IDs, Portal ID and the one-time webhook secret, but excludes the API key. Keep it secure: Stripe cannot recover an existing endpoint secret.
4. Setup reuses stable product IDs, price lookup keys, tagged Portal and webhook URL. Conflicting resources fail verification rather than being silently changed. Review partial results before retrying. If the endpoint already exists, supply its secret securely from Dashboard.
5. Upload the output configuration to the app Worker as secrets, retaining `STRIPE_MODE=disabled`. A customer is bound to the verified Stripe account and mode; changing keys cannot repurpose old customer associations.
6. Run `bun run stripe:preflight` with the intended enabled mode in the command environment. This is read-only: activation, five product/price modes and USD amounts, intervals, Portal period-end cancellation without plan switching, exact webhook URL/events and SDK API version must pass. It cannot prove the signing secret matches the endpoint; verify a real signed delivery and 2xx acknowledgement after activation too.

The API version and events live in `stripe-contract.ts`. Review them whenever upgrading Stripe. Local CLI forwarding uses `--latest` because the installed CLI has no pinned-version listener flag; inspect forwarded `api_version` after upgrades, or use a hosted Test endpoint pinned to the contract version.

## Backup, maintenance and migration

Billing lives in the platform database: one SQLite database, the `PlatformDb` Durable Object in production (`DATA=cloudflare`), `DATA_DIR/platform.sqlite` in local development (`DATA=local`). The scripts below open whichever one their environment is configured for; from an operator machine, production means `DATA=cloudflare` with `SANDBOX_URL` and `SANDBOX_INTERNAL_TOKEN`, which reach the object through the sandbox Worker's internal `/platform` endpoint.

1. Make a full backup in a private mode-0600 file and verify it by opening a copy before modifying production billing. Production: take a `PlatformDb` bookmark first (DEPLOY.md, "Backups"), and test a restore to it on a staging deployment before the first Live migration. Retain the verified rollback artifact.
2. Once the closed-payment release is healthy, set `BILLING_MAINTENANCE=true` on the app Worker and run `UPDATE lb_billing_control SET paused=1 WHERE id=1` against the platform database (production: `curl -X POST "$SANDBOX_URL/platform" -H "authorization: Bearer $SANDBOX_INTERNAL_TOKEN" -d '{"op":"exec","session":null,"sql":"UPDATE lb_billing_control SET paused=1 WHERE id=1","params":[]}'`). The persistent flag stops generation, purchases and wallet grants. Let active jobs/model settlement drain; migration refuses running or unsettled work. Growing writes remain gated while inventory can proceed.
3. Run `bun run stripe:migrate preview /private/path/report.json` with the production platform database configured as above. When associations exist, also inject the original `TEST_STRIPE_SECRET_KEY` and `TEST_STRIPE_ACCOUNT_ID`. The script fetches customer metadata, subscriptions and every Checkout from that Test account and verifies mode/ownership. ID prefixes or Live lookup failures are insufficient evidence. No associations/purchase grants produces an explicit no-op report without a Test key.
4. Review all discrepancies. Run `BILLING_BACKUP_FILE=/private/path/verified.dump bun run stripe:migrate apply /private/path/report.json`. Any blocked account prevents application. The file must be the already verified backup; existence/size checking in the script is not a restore test. Each account is transactional, fingerprinted against preview, archived and marked idempotently. Repeat application skips completed accounts. Test-backed Pro becomes Free; test associations and paid coverage clear. Historical ledgers, projects and publications remain. Independent manual plans remain.
5. Wallet replay consumes Test credits first, preserving remaining manual gifts. New charges record exact wallet debit. Missing historical debit evidence, ambiguous timestamps or balance mismatches block migration. An entirely untouched wallet can be proven by its positive grants and current balance; otherwise resolve history before applying. Negative admin adjustments consume test balance first, then manual balance. Do not invent missing history.
6. Verify `lb_billing_sync` is empty and queued priorities match effective plans. Verify complete object/source/database inventory and `lb_billing_control.storage_ready=true` before reopening writes. The first production inventory gates mutations; failed listings keep the gate closed. Confirm bucket configuration too.
7. Set `paused=0`, then `BILLING_MAINTENANCE=false` on the app Worker. Keep `STRIPE_MODE=disabled` until the Live checks pass. Rollback before activation uses archived before-state plus the verified backup; never blindly overwrite later changes or replay credit grants.

## Test and enable

Regress hosted Test monthly/yearly payments, declined cards, cancellation returns/scroll, duplicate/out-of-order events, renewals and cancellation at period end. Fixture tests alone do not establish hosted delivery.

After preflight and maintenance verification, set `STRIPE_MODE=live` on the app Worker. Verify Live Checkout amounts, return paths, Portal cancellation policy, signed delivery and server-confirmed rights. Never use test cards in Live.

The owner performs one real monthly Pro purchase. Verify the receipt, the Pro rights and the $20 limit in Settings, then refund in Stripe Dashboard. Verify that Pro is revoked, the subscription is cancelled and the durable action completes in Admin. Record refund ID, purchase reference and USD amount.

## Manual operations

Successful refunds automatically revoke unused purchased credits and record consumed refunded credits as separate debt. Full Pro invoice refunds revoke local Pro and durably cancel the corresponding Stripe subscription; partial Pro refunds keep coverage until cumulative full refund. Refund and cancellation remain distinct Stripe operations, so verify both the local action state and remote subscription. Open/won disputes require review; lost Pro disputes revoke rights without inventing refund amounts. Historical unassociated purchases require manual review. See [refund operations](stripe-refunds.md).

Enable Stripe notifications for disputes and webhook failures, assign an operator, and inspect Dashboard regularly. Disputes do not automatically reverse the ledger; preserve evidence and record manual rights/credit decisions. Confirm applicable tax obligations before serving each jurisdiction. Monitor pending entitlement sync attempts, expired paid coverage and Stripe/local purchase reconciliation after launch.
