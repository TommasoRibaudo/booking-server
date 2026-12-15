# Handoff: Phase 3, adding Jaco Vacation

Phase 2 is finished and live (booking-server PRs #6–#11, deployed 2026-12-07). The server can now serve several businesses ("clients"), but in prod only Kalawala is switched on. This document lists:
- what Phase 3 needs from you;
- what will be built;
- the API the Jaco site calls;
- how to roll back;
- the risks.

The hard rule still applies to every step: **Kalawala's behaviour, URLs, data, secrets and availability must not change.**

## 1. Where things stand

| | State |
|---|---|
| Client registry, per-client config/secrets/tokens/ids | Live. Only `kalawala` is registered. |
| `client_id` on every table; every query scoped by client | Live (migrations 0021–0023) |
| `/api/c/:client/...` routes, per-client webhooks, per-client job runs | Live. Inactive: `BOOKING_API_ENABLED_CLIENTS` is unset, so every `/api/c/...` request returns the old 404 |
| Isolation tests (real Postgres, two clients) | Run in CI on every PR |

Prod checks after each deploy were clean: smoke tests passed, the CORS preflight was correct, there were no Lambda errors and no alarms fired.

## 2. What Phase 3 needs from you

Nothing below can be built or tested without these. Items marked **secret** go into Secrets Manager only. Never put them in the repo or in chat.

### Smoobu (blocking)
- [ ] Jaco's Smoobu account: **API key** and **API secret** (secret). The secret is the HMAC signing secret, the same kind Kalawala uses.
- [ ] Jaco's **Smoobu customer id**, used by `checkApartmentAvailability`.
- [ ] The **apartment id** of each Jaco property, plus its name, guest capacity, slug, thumbnail URL and amenities (pet-friendly or not).
- [ ] The **channel** holds should be created on. Kalawala uses 11 (also allowed: 13, 70). Confirm the right one in Jaco's Smoobu.
- [ ] A **webhook secret** for Smoobu → us (secret). Set up Jaco's Smoobu webhook the same way as Kalawala's, pointing at `…/prod/api/c/jaco/webhooks/smoobu` (section 4) and sending `X-Smoobu-Webhook-Secret`.

### PayPal (blocking for card/PayPal payments)
- [ ] A REST app on **Jaco's own PayPal business account**: client id and client secret (secret).
- [ ] A webhook on that app pointing at `…/prod/api/c/jaco/webhooks/paypal`, subscribed to:
  - `CHECKOUT.ORDER.APPROVED`
  - `PAYMENT.CAPTURE.COMPLETED`
  - `PAYMENT.CAPTURE.DENIED`
  - `PAYMENT.CAPTURE.REVERSED`
  - `PAYMENT.CAPTURE.REFUNDED`

  Then give us its **webhook id** (secret).
- [ ] Sandbox or live for the first tests? Jaco can run on the PayPal sandbox (`paypalBaseUrl`) while Kalawala stays live.

### Email (SES)
- [ ] The **sending domain and address** (e.g. `reservas@<jaco-domain>`) and who manages that domain's DNS.
- [ ] The **staff notification address**: deposit reviews, cancellations, help requests. Without one, those emails are skipped.
- [ ] Guest-facing **contact email and WhatsApp link**.

### Website and brand
- [ ] The Jaco site's **origin(s)**, e.g. `https://www.<jaco-domain>`, and the booking page path per language.
- [ ] **Brand:** display name, primary and accent colour, email font.
- [ ] **Languages:** emails need copy for all 9 booking languages (en, es, de, fr, it, pt, he, hi, nl). Do we translate Jaco's copy into all 9, or restrict Jaco to the languages its site offers? Restricting is a small code change.
- [ ] **Reservation id prefix:** I propose `JCO` (giving `JCO-7H3K9QPA`).
- [ ] **PayPal brand name** and order description wording.

### Deposits and policy
- [ ] **Bank transfer / SINPE** details per property: account holder, CRC and USD IBAN, SINPE phone and name. Or confirm Jaco takes no deposits.
- [ ] **Cancellation rules:** cutoff hours, check-in hour, timezone. Kalawala's: check-in 15:00 Costa Rica time (UTC-6), guests can self-cancel until 24 hours before.
- [ ] **Pets:** the plan mentions a per-pet fee and a pet count for Jaco. That is new behaviour, not built yet. Confirm whether it's needed for launch.

### Decisions
- [ ] Is "Jaco Vacation" the business name on emails and PayPal?
- [ ] Should GA4/Meta server-side conversions be on for Jaco? They're off by default for other clients.

## 3. What gets built (one PR and one deploy each, as in Phase 2)

1. **Step 4b: uniqueness per client.**
   - Switch the two `on conflict` targets (idempotency keys, pageview counts) to the per-client indexes.
   - Next deploy: drop the old global unique indexes.
   - Needed before two clients write at the same time. No Kalawala output changes; proven by the isolation suite.
2. **Slug rule.** Allow hyphenated slugs (`casa-jenga`) for non-Kalawala clients, in both the `properties_slug_format` check and `validateCalendarRequest`. Kalawala keeps its current rule.
3. **Jaco client** `src/clients/jaco/`: properties, brand, email copy, links, deposit details, cancellation rules, `reservationPrefix`, `tokens` (`JCO-portal`, `JCO-signed`, `jco-signed-token-v1`), and `settings`.
   - Migration: insert `clients ('jaco', 'Jaco Vacation', false)` and Jaco's `properties` rows.
   - It's registered but **not enabled**, so it has no effect on prod.
4. **Terraform, applied together with the secret** (the first infra change since the split):
   - Secrets Manager entry `booking-server/prod/client/jaco` (section 5), filled in by you;
   - Lambda env `BOOKING_API_CLIENT_SECRETS_ID_PREFIX=booking-server/prod/client/` on the booking-api, webhooks and three job Lambdas;
   - IAM: read on `booking-server/prod/client/*` only;
   - SES: a Jaco domain identity, DKIM and MAIL FROM, and the Jaco from-address added to the `ses:FromAddress` condition. Today that condition only allows `reservations@reservaskalawala.com`, so Jaco's emails would be denied without this.
   - The plan must show only additions, plus the env and policy updates on existing Lambdas. Kalawala's values are untouched.
5. **Switch on in prod, still unannounced:** `BOOKING_API_ENABLED_CLIENTS=jaco`.
   - Run the live E2E (mock, then PayPal sandbox) against `/api/c/jaco/...`, plus the Kalawala smoke tests.
   - Watch the logs filtered by `client=jaco` and Kalawala's alarms.
6. **Jaco Astro pages** call the API (section 4). Launch when the E2E passes.

## 4. API for the Jaco site

- **Client id:** `jaco`
- **API base (prod):** `https://ell3fvgw54.execute-api.us-east-2.amazonaws.com/prod/api/c/jaco`

Every route is Kalawala's route with `/api` replaced by `/api/c/jaco`. Requests, responses, errors, headers and idempotency rules are identical, as documented in `docs/own_booking_engine/api_contract.md`.

| Method | Path (after the base) | Contract section / notes |
|---|---|---|
| GET | `/health` | |
| POST | `/search` | Availability Search |
| GET | `/calendar/:apartmentSlug?month=YYYY-MM&language=` | Calendar Price Dots. Jaco slugs only. |
| GET | `/exchange-rate` | USD → CRC display rate (not in the contract; see `routes.ts`) |
| POST | `/metrics/pageview` | Anonymous pageview beacon (see `siteMetrics.ts`) |
| POST | `/holds` | Create PayPal Hold (`Idempotency-Key` required) |
| GET | `/holds/:bookingSessionId` | Resume a hold from an email link (see `holdResume.ts`) |
| POST | `/paypal/order`, `/paypal/capture` | Create / Capture PayPal Order |
| POST | `/bookings/:id/paypal/create-order`, `/bookings/:id/paypal/capture` | Path-param variants of the same |
| POST | `/deposit-holds` | Create Deposit Hold |
| POST | `/deposit-receipt/upload-url`, `/deposit-receipt/confirm` | Deposit Receipt Upload |
| GET | `/deposit-handoff`; POST `/deposit-handoff/events` | Manual Deposit Handoff |
| POST | `/portal/login` | Portal Login |
| GET | `/portal/reservation/:reservationPublicId` | Portal Reservation |
| POST | `/portal/reservation/:id/help-request`, `/cancel` | Portal Help Request / Cancel Booking |
| PUT | `/portal/reservation/:id/guests` | Guest details update (see `portalPages.ts`) |
| GET/POST | `/staff/deposit-review[/:token]` | Staff only, linked from the staff email |
| POST | `/webhooks/smoobu`, `/webhooks/paypal` | Providers only (section 2) |

**What differs from Kalawala:**
- CORS allows only Jaco's own origins.
- Reservation ids look like `JCO-XXXXXXXX`.
- Portal tokens and deposit and staff links issued by Jaco work only on Jaco's routes, and Kalawala's only on Kalawala's, in both directions. The Jaco site must call **only** `/api/c/jaco/...`.
- The device-id header can be `X-Device-Id`; `X-Kalawala-Device-Id` is also accepted.
- An unknown or disabled client returns `404 {"error":{"code":"not_found",...}}`.

## 5. Jaco's secret entry

The name is `booking-server/prod/client/jaco`. It holds a JSON object. Every value must be at least 16 characters.

```json
{
  "smoobuApiKey": "…",
  "smoobuApiSecret": "…",
  "smoobuWebhookSecret": "…",
  "portalSessionSecret": "<new random value, e.g. openssl rand -base64 48>",
  "tilopayApiKey": "<from Tilopay: Admin > Integración con plataformas>",
  "tilopayApiUser": "<same place>",
  "tilopayApiPassword": "<same place>",
  "captchaSecretKey": "<optional>",
  "ga4ApiSecret": "<optional>",
  "metaCapiAccessToken": "<optional>"
}
```

Jaco takes cards through Tilopay, so the entry has no PayPal credentials (`paypalClientId`, `paypalClientSecret`, `paypalWebhookId`). They are required only from a client on PayPal, and refused from one that isn't. The three Tilopay values may be left out until Diana's account exists; card payments then fail closed (503), and stay off anyway until `cardEnabled` is turned on. Tilopay has one host for test and production; the mode is a switch on the account, so `settings.tilopay.environment` in Jaco's client config must match it. `captchaSecretKey` is the secret of Jaco's own reCAPTCHA v3 keys for jacovacation.com.

The server rejects the entry (503 on Jaco's routes only) if:
- it contains `rdsConnectionString` or `bookingEncryptionKeyBase64`, which are shared and come from Kalawala's entry;
- or `portalSessionSecret` equals Kalawala's.

Kalawala's entry `kalawala/prod/booking-api` is not changed.

## 6. Rollback runbook

| Problem | Action | Effect on Kalawala |
|---|---|---|
| Jaco misbehaving in prod | Remove `jaco` from `BOOKING_API_ENABLED_CLIENTS` and apply. Jaco routes return 404; jobs stop running for Jaco. | None |
| Jaco's secret entry broken | Jaco routes return 503 and job runs log `<worker>_client_failed`. Fix the entry; it's re-read within 5 minutes. | None: the DB pool and Kalawala's secrets never read Jaco's entry |
| A Phase 3 code deploy breaks Kalawala | Revert the PR on `main` and approve the redeploy. Migrations are additive, so the old code runs on the new schema (tested in Phase 2). | Restored |
| Step 4b drop of the global uniques must be undone | Recreate the dropped unique indexes. Data is valid for them while only Kalawala writes. | None |

Logs: filter CloudWatch on `"client":"jaco"`. Kalawala's lines have no client field. Metrics: Jaco has its own series with a `Client=jaco` dimension, so Kalawala's alarms don't include Jaco's traffic.

## 7. Risks

1. **Smoobu account separation.**
   - The calendar cache is keyed by Smoobu apartment id, which assumes ids are unique across Smoobu accounts. They are Smoobu database ids, so they should be. If Jaco's apartments were ever added to Kalawala's Smoobu account instead, availability and holds would cross. Keep the accounts separate.
   - A rates-only (`updateRates`) webhook with no apartment id clears every client's calendar cache. That's harmless, just cache misses.
2. **Shared rate limits.** Smoobu limits per account and PayPal per app, so the two businesses don't share those limits. Our own AWS limits are shared: Lambda concurrency, RDS connections, and the API Gateway and WAF throttles. Jaco traffic counts against the same ceilings as Kalawala.
3. **Shared email reputation.** Jaco sends from its own domain identity but the same SES account. A bounce or complaint spike on Jaco could put the account's sending at risk. The configuration set tracks bounces; watch it after launch.
4. **Jobs.** Jaco's job runs come after Kalawala's in the same invocation, so a slow Jaco Smoobu adds time to each run. The Lambda timeouts have margin today; check the duration metrics after enabling.
5. **Copy and translations.** Emails need all 9 languages unless we restrict Jaco's languages (section 2). Wrong copy is the most likely visible launch bug; the golden-snapshot approach can be extended to Jaco.
6. **Pet fee/count.** Not built. If it's needed for launch, it's new pricing logic and needs its own tests.
7. **No staging.** As in Phase 2, every step lands in prod. Jaco stays disabled until the E2E passes, so the exposure is limited to the deploys themselves. Each one is gated by the unchanged Kalawala snapshots and the isolation suite.
