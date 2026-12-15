# Multi-client booking server: Phase 2 plan

**Goal:** one running server serves several businesses ("clients"). Kalawala is the first client and Jaco Vacation the second.

**Hard rule:** Kalawala's behaviour, URLs, data, secrets and availability do not change. There is **no staging**, so every step lands in prod and must be safe there on its own.

## How we keep Kalawala safe without staging

1. **Default client.** Every existing route, webhook URL and scheduled job means `kalawala`. New clients get new routes only (`/api/c/:client/...`, `/api/webhooks/{smoobu,paypal}/:client`).
2. **Old code keeps working on the new schema.** Every new column is added as `client_id text not null default 'kalawala' references clients(id)`.
   - In Postgres 11 and later, adding a column with a constant default only changes metadata. There's no table rewrite and only a short lock.
   - The currently deployed Lambda, which never writes `client_id`, keeps producing correct Kalawala rows. Rolling back is therefore just redeploying the previous Lambda package, even after the migrations.
3. **Proof of "no change" for every PR.**
   - The existing test suite runs **unchanged**.
   - Before the first refactor, we capture golden snapshots of every Kalawala email (9 languages × 13 types), the PayPal order payload, the Smoobu reservation payloads and the search, hold and portal responses. Each later PR must reproduce them byte for byte.
4. **One PR per deploy.** After each prod deploy we run the smoke tests and the live E2E (mock and sandbox), and watch the alarms and logs for 30 minutes. A Jaco problem can't reach Kalawala until Jaco is switched on.
5. **Jaco stays switched off** (`active: false`, so its routes return 404) until Phase 3 has tested it end to end.

## Design

### Client registry: config in code, plus a `clients` table
- `src/clients/<id>.ts` holds each client's settings. `src/clients/index.ts` resolves a client by id.
- Settings stay in code because properties, bank accounts and brand already live there, and a PR is the review and audit trail.
- The `clients` table exists for foreign keys and integrity. Its id is a slug: `kalawala`, `jaco`.

Per-client settings, moved out of today's hard-coded values:

| Setting | Kalawala today (stays identical) |
|---|---|
| Properties (id, Smoobu apartment, slug, name, capacity, thumbnail, amenities, pet-friendly) | `propertyCatalog.ts` |
| Smoobu customer ID, hold channel | env `SMOOBU_CUSTOMER_ID`, `SMOOBU_HOLD_CHANNEL_ID` |
| Secrets Manager secret id | env `BOOKING_API_SECRETS_MANAGER_SECRET_ID` (same entry, same format) |
| Allowed origins | env `BOOKING_API_ALLOWED_ORIGINS` |
| Booking page path per language; listing URL per language | `frontendLinks.ts` `/es/book`, `/en/book`; `propertyCatalog.ts` `/<slug>`, `/<lang>/<slug>` |
| Email sender, staff address, contact WhatsApp and email | env `SES_FROM_ADDRESS`, `STAFF_NOTIFICATION_EMAIL`, `CONTACT_*` |
| Brand: name, colours, font, footer, place name | `emailTemplates.ts`, `depositConfirm.ts` staff page |
| PayPal brand name and order description | `paypalClient.ts` |
| Smoobu notice prefixes | `holds.ts`, `depositHolds.ts`, `depositConfirm.ts`, `availabilityWatchdog.ts` |
| Bank and SINPE details per property | `depositHandoff.ts` |
| Cancellation rules (cutoff hours, check-in hour, timezone) | `cancellationPolicy.ts` |
| Pet rule (Jaco adds a per-pet fee and a pet count) | `pet` amenity, yes/no flag |
| Hold TTLs (PayPal and deposit) | env `PAYPAL_HOLD_TTL_MINUTES`, `DEPOSIT_HOLD_TTL_HOURS` |
| Reservation id prefix | `KWL-` |
| CAPTCHA secret | secret bundle `captchaSecretKey` |

Kalawala's settings keep reading the same env vars, so Terraform for Kalawala is unchanged.

### Secrets
- Kalawala keeps `kalawala/prod/booking-api` with **no format change**.
- Each new client gets its own entry, e.g. `booking-server/prod/client/jaco`, holding its Smoobu key and secret, Smoobu webhook secret, PayPal client id, secret and webhook id, portal session secret and CAPTCHA secret.
- The database connection string stays in Kalawala's bundle; there is one database.
- Portal and signed-token keys are **per client**, so a token issued for one business never verifies for another.
- IAM read access is widened to the new entries only.

### Data (migrations 0021 and later; additive only)
- `0021_clients.sql`: `clients(id text pk, name, active, created_at)`, seeded with `('kalawala', 'Kalawala', true)`.
- `0022_client_id_columns.sql`: adds `client_id ... default 'kalawala'` to `properties`, `booking_sessions`, `holds`, `payments`, `webhook_events`, `idempotency_keys`, `audit_log`, `portal_sessions`, `portal_login_attempts` and `site_pageview_counts`. Existing rows get Kalawala automatically.
- `0023_per_client_uniqueness.sql`:
  - `properties`: unique `(client_id, smoobu_apartment_id)` and `(client_id, <slug>)`, replacing the global uniques;
  - relax `properties_slug_format` so hyphenated slugs (`casa-jenga`) are allowed for non-Kalawala clients, keeping Kalawala's rule for Kalawala rows;
  - `holds`: unique `(client_id, smoobu_reservation_id)`;
  - `webhook_events`: unique `(client_id, provider, dedupe_key)`;
  - `idempotency_keys`: unique `(client_id, scope, idempotency_key)`;
  - `site_pageview_counts`: `client_id` added to the PK.
  - Each swap creates the new index first and then drops the old one, in the same migration. The tables are small.
- No enum changes are planned. If one is ever needed, it follows the README rule (its own run).
- The overlap EXCLUDE constraint stays keyed on `property_id` (a uuid, globally unique), so it's already safe across clients.

### Requests
- `/api/c/:client/<same path as today>` mirrors every public route: search, calendar, holds, PayPal order and capture, deposit holds, deposit receipt, portal and metrics.
  - The handlers stay the same; the client is resolved by the router and passed in the route request.
  - An unknown or inactive client returns 404 `client_not_found`.
- Old routes are registered with `client = kalawala`.
- **Webhooks:** `/api/webhooks/smoobu/:client` and `/api/webhooks/paypal/:client`. Each verifies with *that client's* secret, webhook id and PayPal credentials.
  - This needs API Gateway child resources `{client}`. That is a Terraform change that **adds** resources; the plan must show only additions for the gateway.
- **CORS:** the allowed origins are the client's own. The CORS headers for old routes stay identical.
- Records the client in every log line and in the request metric dimensions. Kalawala's existing metric series must not change, so the dimension is added only for non-Kalawala clients.

### Scoping (all queries take the client)
- **Lookups that could clash between clients:**
  - Smoobu reservation id in webhooks;
  - apartment id to property;
  - slug in the calendar route;
  - idempotency `(scope, key)`;
  - webhook dedupe;
  - pageview counters.
- **Lookups by a random id** (booking session uuid, reservation public id, portal token hash) must *also* check `client_id`. A Jaco route must never return a Kalawala booking, even if someone knows its id.
- **Caches:** the calendar key and the search baseline key `stay-rates:<arrival>:<departure>` must include the client. The second is a real cross-client leak if left as it is.
- **Rate limits:** the bucket key gets the client added (`kalawala` keeps its current key format).
- **Scheduled jobs:** hold expiry, payment reconciliation and the availability watchdog run once per active client, each with that client's Smoobu and PayPal clients. Kalawala runs first, exactly as now.

## PR sequence (each deployed and verified on prod before the next)

| PR | What | Kalawala risk | Proof |
|---|---|---|---|
| 1 | Golden snapshot tests of today's Kalawala output (no runtime change) | none | tests only |
| 2 | Client registry; Kalawala's hard-coded values move into `clients/kalawala.ts`; handlers receive `client` (still only Kalawala) | refactor | unchanged suite + snapshots byte-identical |
| 3 | Migrations 0021–0022 (`clients`, `client_id` with default). The code writes `client_id` explicitly | schema | old Lambda still writes valid rows; migration dry-run first |
| 4 | Migration 0023 (per-client uniques), plus every query scoped by `client_id` | query change | unchanged suite + new isolation tests |
| 5 | Per-client secrets provider, per-client Smoobu and PayPal clients, per-client token keys | secrets path | Kalawala resolves the same entry; snapshot + live E2E |
| 6 | Client-scoped routes and webhooks, API Gateway `{client}` resources, jobs looping per client, cache, rate-limit and log tagging. A disabled `jaco` client with a fake test property exists **only in tests** | routes, infra | Terraform plan shows additions only; isolation tests; live E2E |
| 7 | Rollback runbook and API contract doc for the Jaco Astro pages | none | docs |

Phase 3 (Jaco's real settings, secrets, properties and SES) comes after this, behind `active: false` until it's tested.

### PR 2 status
Moved into `src/clients/kalawala/`:
- properties
- email copy and brand
- staff page brand
- PayPal brand and description
- Smoobu notices
- bank, SINPE and contact details
- book and listing paths
- cancellation rules

Handlers and jobs read these through `clientFor(config)`, so a config with no `client` means Kalawala.

Kalawala-specific values left in place on purpose:
| Value | Moves in |
|---|---|
| `KWL-` reservation prefix | PR 3/4, once a booking row knows its client |
| `KWL-portal` / `KWL-signed` token header and key label | PR 5. Per-client keys; Kalawala's stay as they are so live links keep working |
| SES sender default in `config.ts` | PR 5 (per-client email config) |
| `X-Kalawala-Device-Id` header, `Kalawala/BookingApi` metric namespace | Not moving. These are technical names; other clients send `X-Device-Id` and get a client metric dimension in PR 6 |

## Isolation tests (they must pass before PR 4 and later go to prod)
With two clients A and B, each with a property and a booking:
- Through A's routes, nothing of B's can be searched, calendared, held, paid, captured, deposited, receipt-uploaded, logged into, read, cancelled or guest-updated. Even B's ids give 404.
- A's webhook URL can't act on B's holds or payments, even with a valid A signature.
- A signed token or portal token issued for A fails verification on B's routes.
- Emails for A's bookings use A's sender, brand and staff address, never B's.
- Each job run for A touches only A's rows and calls only A's Smoobu and PayPal.
- The same `Idempotency-Key` used on A and B doesn't replay across them.

## Rollback
- **Code:** redeploy the previous Lambda package from `s3://$TF_STATE_BUCKET/lambda-packages/prod/`. The exact commands are in the runbook (PR 7, but written before PR 3 deploys).
- **Schema:** never rolled back. Every migration is additive and defaults to Kalawala, so older code keeps working.
- **Infra:** revert the PR and apply. The API Gateway resources are additive.

### PR 3 status
- `0021_clients.sql` creates `clients` and seeds Kalawala as active.
- `0022_client_id_columns.sql` adds `client_id text not null default 'kalawala' references clients(id)` to:
  - `properties`, `booking_sessions`, `holds`, `payments`;
  - `webhook_events`, `idempotency_keys`, `portal_sessions`, `site_pageview_counts`.
- Not tagged yet: `audit_log`, `booking_state_transitions`, `portal_login_attempts` and `provider_reconciliation_runs`. Nothing writes to them, so each gets a column when code starts using it.
- Each RDS repository is built with a client id and writes it on every insert. So does `recordPageview`.
- `lock_timeout = 5s` for the whole migration transaction. A busy table makes the migration fail fast, and the deploy stops before the new code ships.

Dry run on Postgres 15, with the deployed code and the new code against one database:
- no table rewritten;
- deployed code still writes valid rows after 0022, so rollback is safe;
- new code writes `kalawala`;
- an unknown client is rejected by the foreign key;
- the real runner is idempotent;
- with `holds` locked, the migration fails after 5 s with nothing applied, then succeeds on retry.

**Constraint for PR 4 (0023):** the deployed code uses `on conflict (scope, idempotency_key)` and `on conflict (day, path, language, device_category, referrer_category)`. If 0023 drops those uniques, rolling back to PR 3 code would fail every hold and every pageview. 0023 must either keep the old uniques alongside the new per-client ones, or PR 4's code must ship one deploy before the old uniques are dropped.

### PR 4a status
- Every repository read, update, delete and sweep now also requires `client_id` to match the repository's client. That covers 42 statements in sessions, holds, idempotency keys, payments, webhook events and portal sessions.
- `0023_per_client_unique_indexes.sql` adds `(client_id, …)` unique indexes next to the global ones. They are strictly weaker than the global ones, so they can't fail on existing data, and today's `on conflict` targets keep working.
- `src/clientIsolation.pg.test.ts` runs against a real Postgres 15. CI starts one, and locally you set `ISOLATION_DATABASE_URL`. With two clients it checks:
  - neither client can read, list, overlap-check, update, expire, cancel or revoke the other's rows by any id;
  - the expiry sweep claims only its own holds;
  - an unknown client is rejected.
  Removing a single filter makes it fail.

**4b, in two deploys:**
1. Done (8d712f4, deployed 2026-12-12): the `on conflict` targets for idempotency and pageviews use the per-client indexes.
2. Migration 0032 drops the global uniques for idempotency keys and webhook events, and moves the pageview primary key onto the per-client index. The global uniques on `properties` and `holds.smoobu_reservation_id` stay; 0032 says why. Once 0032 is applied, the code must never be rolled back past 8d712f4.

Until 0032 is deployed, two clients can't reuse the same `Idempotency-Key`, receive the same webhook event id or count the same pageview bucket. Kalawala is unaffected.

### PR 5 status
- **`configForClient(base, client)`** (`src/clientConfig.ts`): for Kalawala it returns the Lambda's config object itself. For any other client it returns a copy where these come from the client's `settings`:
  - origins
  - Smoobu account and hold channel
  - PayPal API URL
  - SES sender, staff and contact addresses
  - booking page URL

  Anything the client doesn't set stays empty rather than falling back to Kalawala's:
  - no staff address, so staff emails are skipped;
  - no GA4/Meta tracking;
  - no env CAPTCHA key;
  - no repositories.

  Nothing calls it with another client yet. PR 6's routes and jobs will.
- **Secrets** (`src/clientSecrets.ts`):
  - Each other client reads its own entry `<BOOKING_API_CLIENT_SECRETS_ID_PREFIX><id>`, which holds:
    - Smoobu key, secret and webhook secret;
    - PayPal id, secret and webhook id;
    - portal secret;
    - optionally CAPTCHA, GA4 and Meta secrets.
  - Only the DB connection string and the encryption key come from Kalawala's entry.
  - An entry that reuses Kalawala's portal secret, or carries server-wide values, is rejected.
  - With the prefix unset (prod today), another client gets a 503, never Kalawala's secrets.
- **Tokens:** the `typ` header and signed-token key label are per client (`ClientConfig.tokens`). Kalawala keeps `KWL-portal`, `KWL-signed` and `kwl-signed-token-v1`, and a test pins its token bytes.
- **Reservation ids:** the prefix is per client (`ClientConfig.reservationPrefix`); Kalawala keeps `KWL`.

**Moved to PR 6 / Phase 3:**
- Terraform: `BOOKING_API_CLIENT_SECRETS_ID_PREFIX` on the Lambdas, and IAM read on `booking-server/prod/client/*`. Added with Jaco's entry, so prod gains no permission before there is a secret to read.
- The `AbuseProtection` instance and its CAPTCHA lookup are built once per Lambda; PR 6 makes them per client.
- Staff deposit-review links point at `/api/staff/deposit-review/:token`, which verifies with Kalawala's keys. PR 6 needs a client-scoped staff route.
- Receipt uploads share one S3 bucket (keys are by booking session uuid, and reads go through the client-scoped session lookup).

### PR 6 status
- **Routes:** every client other than Kalawala that is listed in `BOOKING_API_ENABLED_CLIENTS` is served on `/api/c/<id>/<same path as Kalawala>`.
  - `app.ts` strips the prefix and matches the rest against that client's own router, built from `configForClient`. That gives it its own secrets, origins, properties, repositories, CAPTCHA and rate-limit buckets.
  - Route patterns stay `/api/...`, so per-route logic and alarms are unchanged.
- **When the prefix is ignored:** a `/api/c/...` path whose client isn't enabled goes to Kalawala's router exactly as before, which returns 404 `not_found`. Kalawala itself is never served under `/api/c/kalawala`.
- **Webhooks and staff links:**
  - Client webhooks are `/api/c/<id>/webhooks/smoobu` and `/api/c/<id>/webhooks/paypal`, verified with that client's secrets.
  - Staff deposit-review links point at `/api/c/<id>/staff/deposit-review/<token>`. Kalawala's links are unchanged.
- **No Terraform change (differs from the plan above).** `ANY /api/{proxy+}` already sends `/api/c/...` to the booking-api Lambda, which runs the same code with the same role as the webhooks Lambda. So no gateway resources are needed, and Kalawala's gateway isn't redeployed.
- **Jobs:**
  - Hold expiry, payment reconciliation and the availability watchdog run for Kalawala first, exactly as before, then once per enabled client (`src/clientJobs.ts`).
  - A failing client is logged as `<worker>_client_failed` and never stops the others. A Kalawala failure is rethrown after the others have run.
  - The shared DB pool always opens with the server's secrets.
- **Caches:**
  - The search baseline key becomes `stay-rates:<client>:<dates>` for other clients; Kalawala keeps `stay-rates:<dates>`.
  - The calendar key stays `<smoobu apartment id>:<month>`. Smoobu apartment ids are unique across Smoobu accounts, so entries can't mix clients, and webhook invalidation by apartment keeps working.
- **Logs and metrics:** another client's request logs carry `client`, and its request metrics get a `Client` dimension (a separate series). Kalawala's lines and series have no client field, as before.
- **Tests:** `src/clientRoutes.test.ts` (18). Removing the per-client config or letting `/api/c/kalawala` through each fails tests.

**For Phase 3 (Jaco):**
1. Terraform, applied together with Jaco's secret entry:
   - `BOOKING_API_CLIENT_SECRETS_ID_PREFIX`;
   - IAM read on `booking-server/prod/client/*`;
   - `BOOKING_API_ENABLED_CLIENTS=jaco` on the booking-api, hold-expiry, payment-reconciliation and watchdog Lambdas.
2. Relax the slug rule for non-Kalawala clients, both in the `properties_slug_format` check and in `validateCalendarRequest`'s slug validation. Hyphenated slugs currently get a 422.
3. Step 4b (`on conflict` targets, then drop the global uniques), and Jaco's `properties` rows.
4. Per-client server-side conversions (GA4/Meta) if Jaco wants them. They are off for other clients for now.
