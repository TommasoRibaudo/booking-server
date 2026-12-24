# Booking Engine API Contract

Task: 1.4 API contract design
Status: completed
Date: 2026-04-14

## Purpose

Define the first backend API contract for the Kalawala booking engine. This is the implementation boundary between the React frontend, the AWS-hosted booking API, PostgreSQL booking state, Smoobu, PayPal, and the guest portal.

The contract covers availability search, calendar price-dot data, PayPal-only holds, PayPal order/capture, manual deposit handoff, PayPal and Smoobu webhooks, and guest portal endpoints.

## Source Context

References consulted:

- `docs/own_booking_engine/plan.md`
- `docs/own_booking_engine/tasks.md`
- `docs/own_booking_engine/prd.md`
- `docs/own_booking_engine/data_model.md`
- `docs/own_booking_engine/threat_model.md`
- `docs/own_booking_engine/Introduction - Smoobu Api.pdf` (filename on disk uses an en dash)
- Official Smoobu API documentation: `https://docs.smoobu.com/`
- `AGENTS.md`

Smoobu API facts that shape this contract:

- Smoobu requests authenticate with an `Api-Key` header and must be made only from the backend.
- Availability uses `POST https://login.smoobu.com/booking/checkApartmentAvailability`; responses can include `availableApartments`, `prices`, `currency`, and `errorMessages`.
- Reservation creation uses `POST https://login.smoobu.com/api/reservations` and returns a reservation ID.
- Provisional PayPal holds use Smoobu `channelId = 11` (Blocked channel) by default, with config-gated fallback to `channelId = 13` (Direct booking) only if implementation proves it is required.
- Reservation/payment fields include guest details, `language`, `priceStatus`, `prepaymentStatus`, and `depositStatus`; status value `0` means open/not paid and `1` means complete payment.
- Reservation cancellation uses `DELETE https://login.smoobu.com/api/reservations/<reservationId>` and is used by hold expiry cleanup.
- Rates use `GET https://login.smoobu.com/api/rates?apartments[]=...&start_date=YYYY-MM-DD&end_date=YYYY-MM-DD`.
- Apartments use `GET https://login.smoobu.com/api/apartments` for server-side catalog reconciliation.
- Smoobu webhooks include actions such as `updateRates`, `newReservation`, `cancelReservation`, and `updateReservation`.
- Smoobu rate limit is 1000 requests per minute. Backend endpoints must cache and rate-limit public access.

## Contract Principles

- Browser responses never include Smoobu API keys, PayPal secrets, raw provider payloads, Smoobu apartment IDs, or Smoobu reservation IDs.
- Browser responses do not expose raw Smoobu `errorMessages`; they expose safe reason codes and localized message keys.
- Empty availability is a successful `200` response with an empty `properties` array.
- All public write endpoints require `Idempotency-Key`.
- Only backend code can move a booking into `confirmed`, `paid`, `cancelled`, or `expired`.
- Manual deposit creates a real booking: `POST /api/deposit-holds` takes the dates off sale with a Smoobu blocked-channel hold, and staff confirm it via a signed link. It still never creates a `payments` row — the money arrives by bank transfer with no provider record — and it only reaches `booking_confirmed` when a human confirms.
- PayPal browser approval or return URLs are not proof of payment. Final confirmation requires verified PayPal webhook processing or trusted server-side PayPal reconciliation.
- API routes use safe public property IDs and public slugs. Smoobu apartment IDs remain server-side implementation details.

## Common HTTP Conventions

Base path:

```text
/api                 Reservas Kalawala
/api/c/<client>      every other business, once enabled (e.g. /api/c/jaco)
```

Every endpoint in this document exists under both bases, with these differences for a business other than Kalawala:

- Paths are the same after the base: `/api/c/jaco/search`, `/api/c/jaco/portal/login`, and so on.
- Card-payment endpoints exist only for the business's providers: PayPal's for a business on PayPal, Tilopay's for one on Tilopay, both for one that offers both (Kalawala, once its Tilopay is on), and neither while its cards are off. `GET /payment-methods` says which (see "Endpoint: Payment Methods").
- CORS, CAPTCHA, rate limits, hold times, emails and reservation ids (`JCO-…` for Jaco) are the business's own.
- A business that isn't enabled answers `404 not_found` ("Endpoint not found.") on every path.

Request headers:

```text
Content-Type: application/json
Accept: application/json
X-Correlation-Id: <uuid or trace id>
Idempotency-Key: <required for POST write endpoints>
Accept-Language: en | es
```

Server response headers:

```text
X-Correlation-Id: <same id or generated id>
Cache-Control: no-store
```

Calendar responses may use:

```text
Cache-Control: private, max-age=300
X-Cache: hit | miss | stale
```

Dates use `YYYY-MM-DD`. Date ranges are checkout-exclusive: `[arrivalDate, departureDate)`. Timestamps use ISO 8601 UTC. Money uses integer cents plus ISO currency. `language` is always `en` or `es` and is persisted on `booking_sessions.language`.

`quoteId` (format `qt_<ULID>`) is the public quote token returned by the search endpoint and stored as `booking_sessions.quote_id`. It is distinct from `bookingSessionId` (the UUID primary key). Hold creation and deposit-handoff requests that include `quoteId` are validated server-side by looking up `booking_sessions.quote_id`.

## Common Schemas

### ErrorResponse

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Please check the highlighted fields.",
    "fieldErrors": {
      "arrivalDate": ["arrival_date_must_be_future"]
    },
    "retryable": false,
    "correlationId": "01HXEXAMPLE"
  }
}
```

Common error codes:

| Code | HTTP | Meaning |
|---|---:|---|
| `validation_failed` | 422 | Request shape or business validation failed. |
| `unauthorized` | 401 | Login/session is missing or invalid. |
| `forbidden` | 403 | Authenticated principal cannot access the object. |
| `not_found` | 404 | Object is missing or intentionally hidden. |
| `quote_expired` | 409 | Search quote is no longer usable. |
| `property_no_longer_available` | 409 | Just-in-time Smoobu availability recheck failed. |
| `idempotency_conflict` | 409 | Same idempotency key was reused for a different request body. |
| `hold_expired` | 409 | Hold expired before the requested operation. |
| `payment_not_ready` | 409 | Payment is not in the required state. |
| `rate_limited` | 429 | Public rate limit or WAF rule triggered. |
| `provider_unavailable` | 503 | Smoobu or PayPal is unavailable or timing out. |

### PublicProperty

```json
{
  "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
  "slug": "Geco",
  "listingUrl": "/Geco",
  "name": "Casa Geco",
  "guestCapacity": 5,
  "thumbnailUrl": "https://example.com/geco.jpg",
  "amenities": [
    { "code": "wifi", "label": "WiFi" },
    { "code": "ac", "label": "A/C" }
  ]
}
```

Rules:

- `slug` is the canonical English slug without `ES`.
- `listingUrl` is language-aware: `/{slug}` for English, `/{slug}ES` for Spanish.
- `propertyId` is a public opaque UUID from `properties.id`.

### QuotePrice

```json
{
  "currency": "USD",
  "totalAmountCents": 89250,
  "nightlyAverageCents": 12750,
  "nights": 7,
  "includesTaxes": false,
  "rateSource": "smoobu",
  "discount": {
    "source": "long_stay",
    "baseTotalCents": 105000,
    "baseNightlyAverageCents": 15000,
    "amountCents": 15750,
    "percentage": 15
  }
}
```

`discount` is optional and describes a reduction Smoobu **already applied** to
`totalAmountCents` — never one still to be applied.

Smoobu reports no breakdown: `checkApartmentAvailability` returns a single total,
already discounted. The backend reconstructs the baseline by summing `GET
/api/rates` over the nights of the stay, which prices nights individually and so
knows nothing about stay length. `baseTotalCents` is that rack rate.

Rules:

- Only present when the rack rate exceeds the quote by at least 1%. A quote
  *above* the baseline is an extra-guest surcharge, not a negative discount, and
  is left unannotated.
- `source` is `long_stay` unless the search carried a `discountCode`, in which
  case the gap includes that code's effect and is reported as `discount_code`.
- Omitted when the rate lookup fails, when any night is missing from the rate
  table, or when the stay is shorter than the account's shortest long-stay rule
  (five nights) — the lookup is skipped entirely below that.
- The rack rate is display-only. Every price that is charged, held, or reconciled
  is the Smoobu total in `totalAmountCents`.

### GuestDetails

```json
{
  "firstName": "Ana",
  "lastName": "Mora",
  "email": "ana@example.com",
  "phone": "+50688888888",
  "country": "CR",
  "message": "Arriving around 4pm"
}
```

`firstName`, `lastName`, and `email` are required before PayPal hold creation. Guest PII is never included in analytics payloads.

## Endpoint: Availability Search

```text
POST /api/search
```

Purpose:

- Validate any future date range and guest count.
- Call Smoobu availability server-side.
- Persist a `booking_sessions` row in `quoted` state.
- Return safe property summaries and prices.
- Return `200` with no results when nothing is available.

Request:

```json
{
  "arrivalDate": "2026-06-10",
  "departureDate": "2026-06-14",
  "guests": 2,
  "language": "en",
  "discountCode": "5off",
  "source": "booking_page"
}
```

Validation:

- `arrivalDate` must be today or later in Costa Rica local date.
- `departureDate` must be after `arrivalDate`.
- `guests` must be a positive integer.
- `language` must be `en` or `es`.
- `discountCode` is optional and must be normalized server-side before passing to Smoobu.

Server-side Smoobu call:

```text
POST https://login.smoobu.com/booking/checkApartmentAvailability
```

The backend sends configured apartment IDs, arrival/departure, guest count, account/customer context, and optional discount code. The browser never chooses Smoobu apartment IDs.

Success response with results:

```json
{
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
  "quoteId": "qt_01HXEXAMPLE",
  "quoteExpiresAt": "2026-04-14T21:10:00Z",
  "arrivalDate": "2026-06-10",
  "departureDate": "2026-06-14",
  "guests": 2,
  "language": "en",
  "resultsCount": 1,
  "properties": [
    {
      "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
      "slug": "Geco",
      "listingUrl": "/Geco",
      "name": "Casa Geco",
      "guestCapacity": 5,
      "thumbnailUrl": "https://example.com/geco.jpg",
      "amenities": [
        { "code": "wifi", "label": "WiFi" },
        { "code": "parking", "label": "Private parking" }
      ],
      "price": {
        "currency": "USD",
        "totalAmountCents": 51000,
        "nightlyAverageCents": 12750,
        "nights": 4,
        "includesTaxes": false,
        "rateSource": "smoobu"
      },
      "actions": {
        "viewListingUrl": "/Geco",
        "canCreatePayPalHold": true,
        "canUseManualDepositHandoff": true
      }
    }
  ],
  "availabilityWarnings": []
}
```

Success response with no availability:

```json
{
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
  "quoteId": "qt_01HXEXAMPLE",
  "quoteExpiresAt": "2026-04-14T21:10:00Z",
  "arrivalDate": "2026-06-10",
  "departureDate": "2026-06-14",
  "guests": 2,
  "language": "en",
  "resultsCount": 0,
  "properties": [],
  "availabilityWarnings": [
    {
      "code": "no_properties_available",
      "messageKey": "booking.noAvailability"
    }
  ]
}
```

Safe warning codes mapped from Smoobu restrictions:

- `minimum_stay_not_met`
- `guest_capacity_exceeded`
- `arrival_day_restricted`
- `departure_day_restricted`
- `lead_time_restricted`
- `gap_rule_restricted`
- `discount_code_invalid`
- `no_properties_available`

Response notes:

- Raw Smoobu `errorMessages` stay server-side.
- `properties[].actions.viewListingUrl` must be rendered as an `<a>` with `target="_blank"` and `rel="noopener noreferrer"`.
- Search results may be short-cacheable server-side for 10 to 120 seconds, but hold creation must always recheck Smoobu.

## Endpoint: Property List

`GET /properties`. The business's homes for its website: every home with a page, including ones taken off Smoobu, so a site can show "not available right now" instead of a 404. No parameters. `Cache-Control: public, max-age=60`.

```json
{
  "properties": [
    {
      "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
      "slug": "casa-geco",
      "name": "Casa Geco",
      "guestCapacity": 4,
      "thumbnailUrl": "https://…",
      "amenities": [{ "code": "pool", "label": "Pool" }],
      "petFriendly": false,
      "bookable": true,
      "parentSlug": null,
      "unitSlugs": []
    }
  ]
}
```

`bookable` is whether the home can be searched and booked right now. It follows Smoobu within about a minute. `parentSlug` and `unitSlugs` link a complex and its units (Villas Colibri and its Casas); both are empty for other homes.

## Endpoint: Exchange Rate

`GET /exchange-rate`. Display-only reference rates from US dollars, for showing colón and euro estimates beside dollar prices. Every quote, hold and payment stays in dollars.

```json
{
  "base": "USD",
  "quote": "CRC",
  "rate": 507.12,
  "rates": { "CRC": 507.12, "EUR": 0.92 },
  "source": "open.er-api.com",
  "fetchedAt": "2031-01-01T00:00:00.000Z",
  "stale": false,
  "cache": { "status": "hit", "ttlSeconds": 20000 }
}
```

`rate` is the colón rate, kept for older clients. `rates.EUR` is `null` when no source carried it. `stale: true` means every source failed and this is the last known rate (at most 48 hours old). `503 exchange_rate_unavailable` means there is none; hide the estimate.

## Endpoint: Pageview

`POST /metrics/pageview` with `{ "path": "/en/homes/casa-geco", "language": "en" }`. It returns `200 { "status": "ok" }`. The body is an anonymous count, per day, path, language, device type and referrer type, with no cookies and nothing about the visitor, so it needs no consent.

## Endpoint: Resume A Hold

`GET /holds/:bookingSessionId`. Reopens a booking still waiting for payment, from the link in the "payment pending" or deposit-instructions email. It returns the same body as hold creation while the hold is active. For a bank-deposit booking it needs the deposit access token from the email as `Authorization: Bearer`, and also returns `bankInfo` and a fresh `depositAccessToken`. Errors: `404 not_found`, `409 hold_expired`, `409 invalid_booking_state`.

## Endpoint: Release A Hold

`POST /holds/:bookingSessionId/release`, with an `Idempotency-Key` and no body. The guest letting go of their own unpaid hold, to pick another payment method (the site then creates a new hold on the same quote) or to leave without the dates staying blocked. Same auth as resuming: a card hold needs only its `bookingSessionId`; a bank-deposit hold needs its deposit access token as `Authorization: Bearer`.

Response `200 { "bookingSessionId", "reservationPublicId", "status": "released" }`. The session becomes `cancelled` (`cancelledBy: "guest"`, reason `guest_released_hold`), the hold `cancelled`, and its Smoobu reservation is removed. A repeat call answers 200 again and finishes a release whose Smoobu step failed.

It never releases a booking that money may have reached:

- `409 payment_may_be_complete`: a Tilopay hold whose order Tilopay reports as paid, or that Tilopay could not be asked about.
- `409 deposit_under_review`: a bank-deposit hold whose receipt is uploaded.
- `409 booking_already_confirmed`, `409 hold_not_releasable` (expired or otherwise finished), `404 not_found`, `401`/`403` for a bank-deposit hold without its token.
- `502 provider_error`: Smoobu didn't remove the reservation; retry.

A PayPal order is captured only by this server, from `paypal_order_created`, so once released a later PayPal approval can't be captured.

## Endpoint: Payment Methods

`GET /api/payment-methods` (Kalawala) and `GET /api/c/<client>/payment-methods` (other clients).

How a guest of this client can pay right now. A site shows only the options that are on: a client can book by bank deposit only while its card provider is being set up.

Response `200`, `Cache-Control: public, max-age=300`:

```json
{
  "paymentMethods": {
    "card": {
      "enabled": true,
      "provider": "paypal",
      "providers": ["paypal", "tilopay"],
      "installments": { "enabled": false }
    },
    "bankDeposit": { "enabled": true }
  }
}
```

- `card.providers` lists every card provider the guest can pick now, the client's main one first. A site offers each as its own option and sends the chosen one as the hold's `paymentMethod`.
- `card.provider` is the first of `providers` (`"paypal"` or `"tilopay"`), and `null` when `card.enabled` is false. Sites written before `providers` existed keep working from it.
- Each provider has its own switch: `payments.cardEnabled` for the main one, `payments.alsoAccept[].cardEnabled` for the others. A provider that is off is left out of `providers`, and its hold and order routes return 404 (or, for `POST /holds`, refuse it as `paymentMethod`). Its confirm, capture and webhook routes stay, so a payment already under way still completes.
- `card.installments.enabled`: offer paying in instalments (BAC Credomatic Minicuotas) as its own option. It is a Tilopay card payment like any other (`paymentMethod: "tilopay"`); Tilopay's API has no instalments field, so Tilopay switches instalments on in the merchant account and the guest picks the term on Tilopay's page with a BAC credit card. True only when `payments.tilopayInstallments.enabled` and Tilopay is taking the client's cards. Kalawala: off.
- Bank deposit is on for every client.
- Rate-limited as a public read. No idempotency key or captcha.

Kalawala: cards on through PayPal, as before. Jaco: cards off (bank deposit only) until a live Tilopay payment has passed.

## Endpoint: Calendar Price Dots

```text
GET /api/calendar/:apartmentSlug?month=YYYY-MM&language=en
```

Purpose:

- Support listing-page calendar dots.
- Proxy Smoobu rates server-side for the whole visible month.
- Compute dot colors relative to available-date monthly average.
- Cache by `(property_id, month)` for 5 to 10 minutes.
- Invalidate on Smoobu `updateRates` webhook when possible.

Path and query:

- `apartmentSlug`: canonical slug, for example `Geco`, `VillaCoral`, or `Plumeria`. The backend normalizes a trailing `ES` if present.
- `month`: required `YYYY-MM`.
- `language`: optional `en` or `es`; only affects message keys and labels.

Server-side Smoobu call:

```text
GET https://login.smoobu.com/api/rates?apartments[]=<server_apartment_id>&start_date=YYYY-MM-01&end_date=YYYY-MM-last
```

Success response:

```json
{
  "property": {
    "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
    "slug": "Geco",
    "name": "Casa Geco"
  },
  "month": "2026-06",
  "currency": "USD",
  "days": [
    {
      "date": "2026-06-01",
      "available": true,
      "priceCents": 12000,
      "minStay": 2,
      "dot": "green",
      "ariaLabelKey": "calendar.priceLow"
    },
    {
      "date": "2026-06-02",
      "available": false,
      "priceCents": null,
      "minStay": null,
      "dot": "grey",
      "ariaLabelKey": "calendar.unavailable"
    }
  ],
  "stats": {
    "availableNightCount": 23,
    "minPriceCents": 10000,
    "maxPriceCents": 18000,
    "averagePriceCents": 13500
  },
  "cache": {
    "status": "hit",
    "ttlSeconds": 300,
    "generatedAt": "2026-04-14T21:00:00Z"
  }
}
```

Dot rules:

- `grey`: unavailable or missing price.
- `green`: available price below 90 percent of monthly average.
- `yellow`: available price from 90 percent through 110 percent of monthly average.
- `red`: available price above 110 percent of monthly average.

## Endpoint: Create PayPal Hold

```text
POST /api/holds
```

Purpose:

- Start PayPal checkout for one quoted property.
- Recheck Smoobu availability for the exact property, dates, and guest count.
- Create a local hold row with overlap protection.
- Create a real Smoobu provisional hold using `POST /api/reservations`.
- Return hold expiry and booking summary.

Headers:

```text
Idempotency-Key: <required>
X-Correlation-Id: <recommended>
```

Request:

```json
{
  "quoteId": "qt_01HXEXAMPLE",
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
  "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
  "paymentMethod": "paypal",
  "guest": {
    "firstName": "Ana",
    "lastName": "Mora",
    "email": "ana@example.com",
    "phone": "+50688888888",
    "country": "CR",
    "message": "Arriving around 4pm"
  },
  "portalPassword": "correct horse battery staple",
  "termsAccepted": true,
  "marketingConsent": false,
  "withPet": false
}
```

Validation:

- `paymentMethod` must be `paypal`. Manual deposit does not use this endpoint.
- `quoteId`, `bookingSessionId`, and `propertyId` must match the stored quote.
- Quote must not be expired.
- The quoted price and currency must match the just-in-time Smoobu recheck.
- `portalPassword` must satisfy the guest-portal password policy and is stored only as a salted hash.
- `termsAccepted` must be `true`.
- `withPet` (optional, default `false`) is rejected with 409 `property_not_pet_friendly`
  unless the property carries the `pet` amenity — Casa Geco, Rana, Tucano and
  Pappagallo. It is persisted as `booking_sessions.has_pet` and written onto the
  Smoobu reservation notice ("Guest is travelling with a pet.").

Server-side Smoobu calls:

```text
POST https://login.smoobu.com/booking/checkApartmentAvailability
POST https://login.smoobu.com/api/reservations
```

The Smoobu reservation payload is constructed only on the backend. It includes the mapped apartment ID, arrival/departure, guest details, `language`, `channelId: 11`, and payment status fields set to open/not paid (`0`) while PayPal is pending.

Success response:

```json
{
  "booking": {
    "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
    "reservationPublicId": "KWL-8J6K2P9Q",
    "status": "hold_active",
    "language": "en",
    "arrivalDate": "2026-06-10",
    "departureDate": "2026-06-14",
    "guests": 2,
    "property": {
      "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
      "slug": "Geco",
      "listingUrl": "/Geco",
      "name": "Casa Geco",
      "guestCapacity": 5,
      "thumbnailUrl": "https://example.com/geco.jpg",
      "amenities": []
    },
    "price": {
      "currency": "USD",
      "totalAmountCents": 51000,
      "nightlyAverageCents": 12750,
      "nights": 4,
      "includesTaxes": false,
      "rateSource": "smoobu"
    },
    "hold": {
      "status": "active",
      "expiresAt": "2026-04-14T22:00:00Z"
    },
    "payment": {
      "method": "paypal",
      "status": "pending"
    }
  },
  "nextAction": "create_paypal_order"
}
```

Failure responses:

- `409 quote_expired`: rerun search.
- `409 property_no_longer_available`: rerun search and show alternatives.
- `409 idempotency_conflict`: same key reused with different body.
- `503 provider_unavailable`: Smoobu unavailable; no browser-confirmable hold exists unless response explicitly includes `hold.status = active`.

## Endpoint: Create PayPal Order

```text
POST /api/paypal/order
```

Purpose:

- Create a PayPal Orders v2 order for an active hold.
- Store the PayPal order ID and backend-generated PayPal request ID.
- Return only the fields the frontend needs to send the guest to PayPal.

Headers:

```text
Idempotency-Key: <required>
```

Request:

```json
{
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1"
}
```

Validation:

- Booking must be `hold_active`.
- Hold must not be expired.
- Payment amount must equal stored quote amount.

Server-side PayPal call:

- Backend sends `PayPal-Request-Id` derived from the idempotency ledger.
- The full amount is charged in MVP.
- Return and cancel URLs are read from server-side environment configuration (`PAYPAL_RETURN_URL`, `PAYPAL_CANCEL_URL`). They are never accepted from the browser to prevent open-redirect exploitation.

Success response:

```json
{
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
  "reservationPublicId": "KWL-8J6K2P9Q",
  "status": "paypal_pending",
  "paypal": {
    "orderId": "5O190127TN364715T",
    "approvalUrl": "https://www.paypal.com/checkoutnow?token=5O190127TN364715T"
  },
  "amount": {
    "currency": "USD",
    "totalAmountCents": 51000
  },
  "holdExpiresAt": "2026-04-14T22:00:00Z"
}
```

Notes:

- `paypal.orderId` is safe to expose because the PayPal browser flow needs it.
- The response does not confirm payment.
- Repeating the same idempotency key with the same body returns the original response.

## Endpoint: Capture PayPal Order

```text
POST /api/paypal/capture
```

Purpose:

- Capture a PayPal order after guest approval.
- Store capture IDs and raw provider metadata server-side.
- Return a pending/received state to the browser.
- Defer final booking confirmation until verified webhook processing or trusted reconciliation.

Headers:

```text
Idempotency-Key: <required>
```

Request:

```json
{
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
  "paypalOrderId": "5O190127TN364715T"
}
```

Validation:

- Booking must be `paypal_pending`.
- Hold must not be expired.
- PayPal order ID must match the stored payment row.
- Amount and currency returned by PayPal must match stored quote.

Success response:

```json
{
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
  "reservationPublicId": "KWL-8J6K2P9Q",
  "status": "paypal_captured",
  "payment": {
    "method": "paypal",
    "status": "captured",
    "currency": "USD",
    "totalAmountCents": 51000
  },
  "nextAction": "await_confirmation",
  "messageKey": "booking.paymentReceivedConfirmationPending"
}
```

Optional response when confirmation has already been finalized by a verified webhook or reconciliation:

```json
{
  "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
  "reservationPublicId": "KWL-8J6K2P9Q",
  "status": "confirmed",
  "payment": {
    "method": "paypal",
    "status": "paid",
    "currency": "USD",
    "totalAmountCents": 51000
  },
  "nextAction": "show_confirmation"
}
```

Rules:

- The frontend must not treat a PayPal redirect, PayPal approval callback, or locally successful JavaScript event as confirmation.
- Confirmation requires server-side capture verification plus PayPal webhook verification or reconciliation.
- If capture succeeds and Smoobu final update fails, return `paypal_captured` with `nextAction = "await_confirmation"` and alert staff.

## Endpoint: Tilopay Card Payment

For clients that take cards through Tilopay: Jaco, where it is the only provider, and Kalawala, where it sits beside PayPal (`payments.alsoAccept`). Kalawala's paths are under `/api`, its Tilopay mode is `payments.tilopayEnvironment` in its client config, and its Tilopay credentials are the optional `tilopayApiKey`, `tilopayApiUser` and `tilopayApiPassword` in `kalawala/prod/booking-api`. All paths are under the client's base, `/api/c/<client>`. The website side is `jaco-vacation-web` `docs/TILOPAY_CONTRACT.md`; this section answers its questions. Hold and order routes exist only while the client's cards are on (`GET /payment-methods`). Confirm and the webhook stay as long as the client is on Tilopay, so a payment already made still completes.

Headers as for every write: `Idempotency-Key`, `X-Device-Id`, `X-Correlation-Id`, and `X-Captcha-Token` when retrying after `403 captcha_required`.

### 1. `POST /holds`

The same body as a PayPal hold, with `paymentMethod: "tilopay"`. A value the client doesn't take now is `422` with `fieldErrors.paymentMethod: ["payment_method_must_be_tilopay"]`, or `["payment_method_must_be_paypal_or_tilopay"]` for a client that takes both. The response is the usual hold response. `booking.payment` is `{ "method": "tilopay", "status": "pending" }` and `nextAction` is `"start_card_payment"`.

`actions.canCreateCardHold` is not sent; search still sends `canCreatePayPalHold` as before. The site's default (absent means allowed) is right. Use `GET /payment-methods` to know whether cards are on.

### 2. `POST /tilopay/order`

Request `{ "bookingSessionId": "<uuid>", "billingAddress": { "address": "100 Main St", "city": "Miami", "state": "Florida", "postalCode": "33101", "country": "US" } }`.

`billingAddress` is optional and is the cardholder's address. It goes to Tilopay and is not stored, so send it again on a retry. `country` is a two-letter ISO code, `state` a name or a code, `postalCode` optional; the rest is required. Without it, or with a state Tilopay doesn't know in that country, Tilopay's page asks the guest for the address. Broken fields answer `422` with `billingAddress.<field>`.

Response `200`:

```json
{
  "paymentUrl": "https://secure.tilopay.com/...",
  "orderId": "JCO-7H3K9QPA",
  "booking": { "bookingSessionId": "...", "reservationPublicId": "JCO-7H3K9QPA", "status": "hold_active", "price": { "currency": "USD", "totalAmountCents": 51000 }, "hold": { "status": "active", "expiresAt": "..." }, "...": "..." },
  "nextAction": "redirect_to_payment"
}
```

- `orderId` is Tilopay's order number: the reservation id for the first payment page, then `JCO-7H3K9QPA-2`, `-3`... Tilopay refuses a number that was used before as a duplicate transaction, so no page repeats one. Use `booking.reservationPublicId` for the reservation id.
- A repeat call returns a new, usable `paymentUrl` under a new `orderId`. The earlier pages still work and are checked too. If Tilopay has already taken the money for this booking, no new page is handed out: the booking is confirmed and the call returns `409 booking_already_confirmed`.
- Tilopay sends the guest back to `<origin><bookPath>/return/?<Tilopay's parameters>`, e.g. `https://www.jacovacation.com/en/book/return/?code=1&order=JCO-…&tpt=…&auth=…&OrderHash=…`. The origin is the request's `Origin` if it is one of the client's allowed origins, otherwise `bookingPageBaseUrl`. Paid, declined and cancelled all come back to this one address.
- Errors: `404 not_found`, `409 hold_expired`, `409 invalid_booking_state`, `409 payment_already_failed`, `409 booking_already_confirmed`, `502`/`503` from Tilopay (retryable).

### 3. `POST /tilopay/confirm`

Request `{ "bookingSessionId": "<uuid>", "returnQuery": "<the return page's whole query string, without ?>" }`, at most 4096 characters.

The server never confirms on the return alone. It asks Tilopay for the order (`consult`) and confirms only an approved payment with exactly the booking's amount and currency, made in the Tilopay mode the client expects (`settings.tilopay.environment`). So a test payment can never confirm a real stay. The return's `OrderHash` is checked and logged but nothing depends on it yet, because Tilopay's algorithm is private.

Response `200` (also on every repeat call once confirmed):

```json
{
  "booking": { "bookingSessionId": "...", "reservationPublicId": "JCO-7H3K9QPA", "status": "booking_confirmed", "confirmedAt": "...", "...": "..." },
  "payment": { "method": "tilopay", "status": "captured", "orderId": "JCO-7H3K9QPA", "transactionId": "4300", "capturedAt": "..." }
}
```

| Status | `error.code` | Meaning | Dates |
| --- | --- | --- | --- |
| 402 | `payment_declined` | Tilopay returned a code other than 1 and has no approved payment | Still held |
| 409 | `payment_cancelled` | The guest cancelled on Tilopay's page | Still held |
| 409 | `payment_not_completed` | No approved payment at Tilopay, and the return doesn't claim one (left the page) | Still held |
| 409 | `hold_expired` | The hold ended before payment | Gone |
| 409 | `payment_already_failed` | Reconciliation gave up on this payment | Gone |
| 409 | `payment_reference_mismatch` | The return is for another order | - |
| 409 | `payment_not_verified` | Tilopay reports an approval in the wrong mode, amount or currency (staff are alerted), or the return says approved and Tilopay's lookup has no approval yet | Guest should contact the business, not pay again |
| 409 | `payment_received_after_hold_expired` | Paid after the hold ended; recorded and flagged for a full refund | Gone |

### 4. `POST /webhooks/tilopay`

The server passes this address to Tilopay as `webhook` on every order, when the server knows its public base URL (`DEPOSIT_STAFF_CONFIRM_BASE_URL`). Tilopay posts once and never retries. There is no signature header, so the server records the event (duplicates ignored), looks the order up with `consult`, and confirms only what Tilopay backs. It always answers 200.

### 5. Reconciliation

The payment reconciliation job looks up every Tilopay order still waiting, every run. Approved means it confirms as above. Not paid once the hold is gone means it marks the payment failed. Anything else waits.

### Refunds

Manual. Staff refund in Tilopay's panel. A guest cancellation, or a payment after the hold ended, sets the payment to `refund_flagged` for staff, as for PayPal.

### Still to confirm with a live Tilopay account

The OrderHash algorithm, including a thousands separator in the amount; the `environment` value of live payments; whether the address fields can be placeholders; the page language parameter; and consult's answer for an unknown order. Each is marked UNCONFIRMED in `booking-api/src/tilopayClient.ts`.

## Endpoint: Manual Deposit Handoff Instructions

```text
GET /api/deposit-handoff?language=en&quoteId=qt_01HXEXAMPLE&propertyId=b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111
```

Purpose:

- Return localized offline contact/payment instructions.
- Make clear that the custom engine does not confirm manual deposit bookings.
- Avoid creating holds, payments, or confirmed states.

Query:

- `language`: required `en` or `es`.
- `quoteId`: optional; used only to personalize dates/property if still available.
- `propertyId`: optional; must match the quote when present.

Success response:

```json
{
  "language": "en",
  "status": "manual_deposit_handoff",
  "isBookingConfirmed": false,
  "doesCreateHold": false,
  "messageKey": "deposit.handoffIntro",
  "instructions": {
    "titleKey": "deposit.title",
    "bodyKeys": [
      "deposit.notConfirmed",
      "deposit.staffWillConfirm",
      "deposit.contactUs"
    ],
    "contactMethods": [
      {
        "type": "whatsapp",
        "label": "+506 8463 2276",
        "url": "https://wa.me/50684632276"
      },
      {
        "type": "email",
        "label": "reservas.kalawala@gmail.com",
        "url": "mailto:reservas.kalawala@gmail.com"
      }
    ]
  },
  "bookingContext": {
    "quoteId": "qt_01HXEXAMPLE",
    "property": {
      "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
      "slug": "Geco",
      "listingUrl": "/Geco",
      "name": "Casa Geco"
    },
    "arrivalDate": "2026-06-10",
    "departureDate": "2026-06-14",
    "guests": 2
  }
}
```

Rules:

- This endpoint may read a quote but must not create a hold.
- This endpoint must not create a `payments` row.
- This endpoint must not return "confirmed" copy.

> **Legacy.** This read-only handoff has no frontend caller since the deposit
> checkout shipped — the booking page now goes to `POST /api/deposit-holds`
> instead. The endpoint is retained only so older bundles do not 404, and can be
> removed once none are in circulation.

## Endpoint: Create Deposit Hold

```text
POST /api/deposit-holds
```

Purpose:

- Take the dates off sale while a bank transfer or SINPE payment clears.
- Collect the same guest details and portal password as the PayPal checkout.

Headers:

```text
Idempotency-Key: <required>
```

Request: same shape as `POST /api/holds` without `paymentMethod` or
`nonRefundable` — deposit bookings are always on the flexible rate. `withPet` is
accepted and enforced exactly as it is on the PayPal path.

Success response (200): the hold response, plus

```json
{
  "payment": { "method": "manual_deposit", "status": "pending" },
  "bankInfo": { "sinpePhone": "...", "sinpeName": "...", "bankAccount": { "...": "..." } },
  "depositAccessToken": "<signed, scoped to this booking session>",
  "depositAccessTokenExpiresInSeconds": 86400,
  "nextAction": "upload_deposit_receipt"
}
```

Rules:

- Creates a Smoobu reservation on the blocked channel, same as a PayPal hold.
- Session reaches `hold_active` with `payment_method = 'manual_deposit'`. It does
  **not** create a `payments` row, and portal login stays refused (403
  `booking_not_confirmed`) until staff confirm.
- Hold TTL is `min(DEPOSIT_HOLD_TTL_HOURS, half the time until check-in)`, floored
  at one hour, so an imminent stay is not blocked for a day and a half.
- If nobody confirms, the existing hold-expiry worker releases it.

## Endpoint: Deposit Receipt Upload

```text
POST /api/deposit-receipt/upload-url
POST /api/deposit-receipt/confirm
```

Both require `Authorization: Bearer <depositAccessToken>` scoped to the booking
session in the body. Without it the only gate would be a booking session id.

- `upload-url` returns a presigned S3 PUT. It deliberately does **not** sign a
  `Content-Length`: SigV4 signs whatever headers are present, so pinning the
  length would force the browser to upload exactly that many bytes or get a 403.
- `confirm` verifies the object exists, enforces the size cap against what
  actually landed, stores the key on the booking session, adds a presigned link
  to the Smoobu reservation notice, and returns `receiptUrl` (presigned GET — the
  bucket is private, so a plain object URL would 403).

## Endpoint: Staff Deposit Review

```text
GET  /api/staff/deposit-review/:token
POST /api/staff/deposit-review
```

The only non-guest surface in the system, and it has no login. Access is a signed
token carried in the emailed link, scoped to one booking session and one action
(`deposit_confirm` or `deposit_reject`), expiring after
`DEPOSIT_CONFIRM_TOKEN_TTL_HOURS` (default 7 days).

- The token uses the same envelope as portal sessions but a distinct `typ`
  header, compared before the signature — so neither family can be replayed
  against the other's routes.
- The signing key is derived from `portalSessionSecret`, not stored separately.
  Adding a field to `BookingProviderSecrets` would put it in `REQUIRED_FIELDS`
  and 503 the whole API in any environment whose secret lagged the deploy.
- **GET renders, POST mutates.** Email scanners and link-preview bots fetch URLs
  in messages unattended; a mutation on the GET would let a scanner confirm
  bookings. The GET returns a one-screen HTML review with a single button.
- Confirming is idempotent by status guard: the update requires `hold_active`, so
  a second click reports "already confirmed" rather than acting twice. The
  token's `jti` is recorded in `deposit_confirm_token_jti`, making a forwarded
  and reused link auditable.
- Confirming also flips the hold to `converted`. Left `active`, the expiry worker
  would cancel the Smoobu reservation of a confirmed booking when the TTL elapsed.

## Endpoint: Manual Deposit Handoff Event

```text
POST /api/deposit-handoff/events
```

Purpose:

- Record a consent-aware funnel event or notify staff through existing channels.
- Support task 4.4 without creating payment or booking state.

Headers:

```text
Idempotency-Key: <required>
```

Request:

```json
{
  "quoteId": "qt_01HXEXAMPLE",
  "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
  "language": "en",
  "contactMethod": "whatsapp",
  "analyticsConsent": true
}
```

Success response:

```json
{
  "recorded": true,
  "status": "manual_deposit_handoff",
  "isBookingConfirmed": false,
  "messageKey": "deposit.contactEventRecorded"
}
```

Rules:

- Event name: `manual_deposit_handoff_clicked`.
- This is an inquiry/lead event, not a purchase event.
- It must not transition the booking to `paid` or `confirmed`.

## Endpoint: PayPal Webhook

```text
POST /api/webhooks/paypal
```

Purpose:

- Verify PayPal webhook authenticity.
- Store webhook event IDs for dedupe.
- Apply payment and booking state transitions idempotently.

Headers PayPal sends:

```text
PAYPAL-AUTH-ALGO: ...
PAYPAL-CERT-URL: ...
PAYPAL-TRANSMISSION-ID: ...
PAYPAL-TRANSMISSION-SIG: ...
PAYPAL-TRANSMISSION-TIME: ...
```

Request:

- Raw PayPal webhook JSON body.
- The Lambda/API Gateway integration must preserve raw body bytes for signature verification.

Verification:

- Before fetching or trusting the certificate, validate that `PAYPAL-CERT-URL` uses `https` and its hostname ends with `.paypal.com` or `.paypal.com.` (to prevent SSRF via attacker-controlled cert URLs). Reject the webhook with `400` if the URL fails this check.
- Backend calls PayPal webhook signature verification with configured `PAYPAL_WEBHOOK_ID`.
- Invalid signatures return `400` and do not write state transitions.
- Duplicate verified events return `200` after dedupe lookup.

Accepted event examples:

- `CHECKOUT.ORDER.APPROVED`
- `PAYMENT.CAPTURE.COMPLETED`
- `PAYMENT.CAPTURE.DENIED`
- `PAYMENT.CAPTURE.REFUNDED` (record and alert; automated refunds are out of MVP)
- `PAYMENT.CAPTURE.REVERSED` (record and alert)

Success response:

```json
{
  "received": true
}
```

Processing rules:

- `PAYMENT.CAPTURE.COMPLETED` must match expected PayPal order ID, capture ID, amount, and currency before setting payment paid.
- State transitions use DB locks/transactions.
- Confirmation requires the existing Smoobu hold/reservation ID. If Smoobu final update fails after capture, mark the booking for staff attention and retry/reconcile.
- Always return `2xx` for verified duplicate events to stop provider retries.

## Endpoint: Smoobu Webhook

```text
POST /api/webhooks/smoobu
```

Purpose:

- Ingest Smoobu reservation/rate events.
- Dedupe events.
- Invalidate rates/availability cache.
- Trigger reconciliation when provider state changes.

Authentication:

Use one of these implementation options, decided in backend scaffold:

- Secret path segment: `/api/webhooks/smoobu/<secret>`.
- Shared-secret header: `X-Smoobu-Webhook-Secret`.

Do not use query-string secrets for the new backend endpoint.

Request:

Smoobu payload shape can vary by action. Store the raw verified payload server-side, but process through a normalized wrapper:

```json
{
  "action": "updateRates",
  "data": {
    "id": 123456,
    "apartmentId": 98765
  }
}
```

Success response:

```json
{
  "received": true
}
```

Processing rules:

- `updateRates`: invalidate `(property_id, affected_months)` calendar cache where possible; otherwise invalidate the whole property month cache.
- `newReservation`, `cancelReservation`, `updateReservation`: insert webhook event and enqueue reconciliation for affected reservation/property/date range.
- Risky booking state transitions should re-fetch Smoobu state rather than trust the webhook payload alone.
- Duplicate events return `200`.

## Endpoint: Portal Login

```text
POST /api/portal/login
```

Purpose:

- Authenticate a guest using `reservationPublicId` plus password.
- Rate-limit by reservation ID hash, IP, and device/user-agent signal.
- Return an HttpOnly session cookie and safe booking summary.

Request:

```json
{
  "reservationPublicId": "KWL-8J6K2P9Q",
  "password": "correct horse battery staple",
  "language": "en"
}
```

Validation:

- Use the same generic response for unknown reservation ID and wrong password.
- Lock or slow attempts after repeated failures.
- Password hashes use Argon2id, bcrypt, or scrypt; never store plaintext.

Success response headers:

```text
Set-Cookie: kalawala_portal_session=<opaque>; HttpOnly; Secure; SameSite=Lax; Path=/api/portal
```

Success response:

```json
{
  "authenticated": true,
  "reservationPublicId": "KWL-8J6K2P9Q",
  "booking": {
    "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
    "reservationPublicId": "KWL-8J6K2P9Q",
    "status": "confirmed",
    "language": "en",
    "arrivalDate": "2026-06-10",
    "departureDate": "2026-06-14",
    "guests": 2,
    "property": {
      "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
      "slug": "Geco",
      "listingUrl": "/Geco",
      "name": "Casa Geco",
      "guestCapacity": 5,
      "thumbnailUrl": "https://example.com/geco.jpg",
      "amenities": []
    },
    "payment": {
      "method": "paypal",
      "status": "paid"
    }
  }
}
```

Failure response:

```json
{
  "error": {
    "code": "invalid_portal_credentials",
    "message": "Reservation ID or password is incorrect.",
    "retryable": true,
    "correlationId": "01HXEXAMPLE"
  }
}
```

Use the same failure response for not found and bad password.

## Endpoint: Portal Reservation

```text
GET /api/portal/reservation/:reservationPublicId
```

Purpose:

- Return the current reservation summary for an authenticated guest.
- Hide internal provider IDs and raw provider state.

Authentication:

- Requires valid `kalawala_portal_session` cookie or equivalent bearer token.
- Session principal must match `reservationPublicId`.

Success response:

```json
{
  "booking": {
    "bookingSessionId": "3d0f8ac0-5c30-4b09-bb49-12fd1df120f1",
    "reservationPublicId": "KWL-8J6K2P9Q",
    "status": "confirmed",
    "language": "en",
    "arrivalDate": "2026-06-10",
    "departureDate": "2026-06-14",
    "guests": 2,
    "property": {
      "propertyId": "b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111",
      "slug": "Geco",
      "listingUrl": "/Geco",
      "name": "Casa Geco",
      "guestCapacity": 5,
      "thumbnailUrl": "https://example.com/geco.jpg",
      "amenities": []
    },
    "price": {
      "currency": "USD",
      "totalAmountCents": 51000,
      "nightlyAverageCents": 12750,
      "nights": 4,
      "includesTaxes": false,
      "rateSource": "smoobu"
    },
    "payment": {
      "method": "paypal",
      "status": "paid"
    },
    "ratePlan": "flexible",
    "cancellation": {
      "cancellable": true,
      "deadline": "2026-06-09T21:00:00.000Z"
    },
    "availableActions": [
      "request_help",
      "update_guests",
      "cancel_booking"
    ]
  }
}
```

`cancellation.deadline` is 24 hours before check-in (15:00 America/Costa_Rica).
When `cancellable` is false a `reasonCode` is present: `non_refundable_rate`,
`rate_plan_unknown`, `cancellation_window_closed`, `invalid_booking_state` or
`already_cancelled`.

Rules:

- Portal reads must not trigger provider writes.
- `availableActions` and `cancellation` are evaluated server-side from
  `cancellationPolicy.ts`. Clients render from them rather than re-deriving the
  policy, so the action a guest is offered always matches what the API allows.
- `cancel_booking` performs a real cancellation — see Portal Cancel Booking.

## Endpoint: Portal Help Request

```text
POST /api/portal/reservation/:reservationPublicId/help-request
```

Purpose:

- Let the guest ask for help or changes.
- Create an audit/support event and notify staff through existing channels.
- Do not mutate Smoobu or PayPal state.

Headers:

```text
Idempotency-Key: <required>
```

Request:

```json
{
  "type": "date_change",
  "message": "Can we arrive one day earlier?",
  "preferredContactMethod": "email"
}
```

Allowed `type` values:

- `general`
- `date_change`
- `guest_count_change`
- `arrival_time`
- `other`

Success response:

```json
{
  "requestId": "req_01HXEXAMPLE",
  "recorded": true,
  "messageKey": "portal.requestReceived"
}
```

## Endpoint: Portal Guest Count

`PUT /portal/reservation/:reservationPublicId/guests` with `{ "guests": 3 }`, signed in (`Authorization: Bearer <portal token>`). It changes the number of guests on a confirmed booking, within the home's capacity, in Smoobu and then in the database. It returns `{ "status": "updated", "message": "…", … }` followed by the same reservation fields as `GET /portal/reservation/:reservationPublicId`. Errors: `400 guest_count_exceeds_capacity`, `400 validation_error`, `409 invalid_booking_state` (not confirmed), `502 provider_error` (Smoobu didn't take the change; nothing was changed).

## Endpoint: Portal Cancellation Request (deprecated)

```text
POST /api/portal/reservation/:reservationPublicId/cancellation-request
```

Superseded by Portal Cancel Booking below. Retained for one release so browser
sessions running an older bundle do not 404. It records a request and changes
nothing — no Smoobu call, no state transition.

Success response:

```json
{
  "status": "received",
  "message": "Your cancellation request has been received..."
}
```

## Endpoint: Portal Cancel Booking

```text
POST /api/portal/reservation/:reservationPublicId/cancel
```

Purpose:

- Cancel a confirmed booking on the guest's own authority.
- Release the dates by deleting the Smoobu reservation.
- Flag any captured payment for a manual refund by staff.

This replaces the MVP position that cancellation is request-only. Refunds are
still never automatic: the API does not call PayPal's refund endpoint. It sets
the payment to `refund_flagged` and emails staff with the capture ID.

Headers:

```text
Authorization: Bearer <portal session token>
Idempotency-Key: <required>
```

Request:

```json
{
  "reason": "Travel plans changed",
  "message": "Optional extra detail for staff."
}
```

Success response (200):

```json
{
  "status": "cancelled",
  "message": "Your booking has been cancelled and the dates released...",
  "reservation": { "status": "cancelled", "cancelledAt": "...", "cancellationReason": "..." },
  "hold": { "status": "cancelled" },
  "payment": { "status": "refund_flagged" },
  "refund": { "status": "manual_review", "paypalCaptureId": "3XY..." }
}
```

`refund.status` is `not_applicable` when no payment was ever captured. A confirmed SINPE or
bank-transfer booking returns `manual_review` with no transaction id: staff send the money back by hand.

Policy (see `booking-api/src/cancellationPolicy.ts`):

- Check-in is treated as 15:00 America/Costa_Rica. `arrival_date` is a bare
  `date`, so without a fixed hour the 24-hour boundary is ambiguous by a day.
- Flexible bookings can be cancelled until 24 hours before check-in.
- Non-refundable bookings cannot be cancelled online at all.
- Bookings predating migration 0013 have no `rate_plan` and fail closed — they
  cannot be classified retroactively, so those guests are routed to staff.

Errors:

| Status | Code | When |
| --- | --- | --- |
| 403 | `cancellation_window_closed` | inside the 24-hour window |
| 403 | `cancellation_not_allowed` | non-refundable, or unknown rate plan |
| 409 | `invalid_booking_state` | the booking was never confirmed |
| 502 | `provider_error` | Smoobu rejected the cancellation |

Rules:

- Smoobu is called **before** any local write. On a provider failure the endpoint
  returns 502 having changed nothing, so a retry is safe.
- A Smoobu 404 is treated as success — the reservation is already gone, which is
  the outcome being asked for.
- Local writes go session-first, then hold, then payment. The session reaches its
  terminal state before the hold moves, which makes the `cancelReservation`
  webhook Smoobu echoes back a no-op rather than a race.
- Repeat submits return 200 with the same terminal state and do not call Smoobu
  again.

## Internal Workers And Non-Public Routes

These are not browser-callable public APIs, but the implementation must reserve contracts for them:

| Worker | Trigger | Provider calls |
|---|---|---|
| Hold expiry | Schedule, every 1 to 5 minutes | `DELETE /api/reservations/<reservationId>` for expired Smoobu holds. |
| Payment reconciliation | Schedule | PayPal order/capture lookup for pending captures. |
| Smoobu reconciliation | Webhook or schedule | Smoobu reservation/rates lookup for affected objects. |
| Rates cache invalidation | Smoobu `updateRates` webhook | No browser response side effects. |

Workers write `audit_log`, `booking_state_transitions`, and `webhook_events` or reconciliation tables as applicable.

## State Transition Summary By Endpoint

| Endpoint | Allowed starting state | Possible resulting state |
|---|---|---|
| `POST /api/search` | none or abandoned session | `quoted` |
| `POST /api/holds` | `quoted` | `hold_active`, `failed` |
| `POST /api/paypal/order` | `hold_active` | `paypal_pending` |
| `POST /api/paypal/capture` | `paypal_pending` | `paypal_captured`, `confirmed`, `failed` |
| `GET /api/deposit-handoff` | any quoted/search context | no booking state mutation |
| `POST /api/deposit-handoff/events` | any quoted/search context | no paid/confirmed mutation |
| `POST /api/webhooks/paypal` | provider event dependent | `paid`, `confirmed`, `failed`, or no-op |
| `POST /api/webhooks/smoobu` | provider event dependent | cache invalidation, reconciliation, or no-op |
| `POST /api/portal/login` | confirmed/payment-pending guest booking | no booking state mutation |
| Portal request endpoints | authenticated portal session | support/audit record only |
| Hold expiry worker | `hold_active`, `paypal_pending` | `expired`, `cancelled`, or retry-needed |

## Idempotency Rules

Write endpoint scopes:

- `booking.hold.create`: `POST /api/holds`
- `booking.paypal.order.create`: `POST /api/paypal/order`
- `booking.paypal.capture`: `POST /api/paypal/capture`
- `booking.deposit_handoff.event`: `POST /api/deposit-handoff/events`
- `portal.help_request.create`: `POST /api/portal/reservation/:id/help-request`
- `portal.cancellation_request.create`: `POST /api/portal/reservation/:id/cancellation-request`

Rules:

- Store `scope`, `idempotency_key`, `request_hash`, `status`, `response_status`, and `response_body`.
- Same key and same request body returns the original response.
- Same key and different request body returns `409 idempotency_conflict`.
- In-progress keys use a short lock timeout so crashed requests can be retried safely.
- PayPal order/capture requests use the same logical idempotency key to build/store PayPal `PayPal-Request-Id`.

## Logging And Redaction

Log:

- correlation ID
- endpoint
- public booking/session IDs
- public reservation ID
- state transition names
- provider operation name
- safe provider object references when needed for support

Never log:

- Smoobu `Api-Key`
- PayPal access tokens or client secrets
- portal passwords or password hashes
- raw guest message text unless explicitly classified for support retention
- session cookies
- raw webhook headers that contain signatures
- raw provider payloads in frontend-visible logs

## Acceptance Checks For Task 1.4

- Search, hold, PayPal, deposit-handoff, webhook, calendar, and portal endpoints have request/response schemas.
- Empty availability is explicitly a `200` response.
- Search and calendar responses use public slugs and property IDs, not Smoobu apartment IDs.
- Hold creation is PayPal-only and requires a just-in-time Smoobu availability recheck.
- Manual deposit cannot create a hold, payment, paid state, or confirmed booking.
- PayPal capture does not let the browser assert confirmation.
- Webhooks are idempotent and PayPal webhooks require signature verification.
- Portal login uses non-enumerating failures and authenticated portal reads.
- Public write endpoints require idempotency keys.
- Smoobu upstream errors and restriction messages are mapped to safe guest-facing codes.
