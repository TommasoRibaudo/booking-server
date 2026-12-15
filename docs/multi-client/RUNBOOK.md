# Runbook: running more than one business

The booking server serves Kalawala and, once switched on, Jaco Vacation. This page covers how to switch a business on and off, how to undo each kind of change, and what to do when an alarm fires. The design is in `plan.md`; the setup steps are in `HANDOFF-phase3.md`.

## How a business is served

| | Kalawala | Any other business (Jaco) |
| --- | --- | --- |
| API paths | `/api/...`, as always | `/api/c/<id>/...`, e.g. `/api/c/jaco/search` |
| Config | `src/clients/kalawala` plus the environment, unchanged | `src/clients/<id>/index.ts` |
| Secrets | `kalawala/prod/...` entries, unchanged | one entry, `booking-server/prod/client/<id>` |
| Served when | always | its id is in `BOOKING_API_ENABLED_CLIENTS` |

A business that isn't enabled behaves as if it didn't exist: its paths answer `404 Endpoint not found`, and the scheduled jobs skip it.

## Switching Jaco on

1. Everything in Phase 5 of the handoff has passed on staging (`https://jaco-staging.reservaskalawala.com`).
2. Remove the staging and `localhost` origins from `src/clients/jaco/index.ts` (and from `extra_clients` in the production tfvars), and deploy.
3. Tell David. Pick a time outside Kalawala's busy booking hours.
4. In the production tfvars set `booking_api_enabled_clients = "jaco"`.
5. `terraform plan`: it must show **only** the booking Lambdas' `BOOKING_API_ENABLED_CLIENTS` changing. Anything else: stop.
6. Apply from `main`, never from a branch.
7. Check: `GET /api/c/jaco/properties` lists Jaco's homes, and `GET /api/properties` still lists Kalawala's, unchanged.

Card payments are a second switch: `payments.cardEnabled` in Jaco's config (off until a live Tilopay payment has passed), and `PUBLIC_CARD_PAYMENTS=true` on the website.

## Switching Jaco off

The same Terraform change in reverse: `booking_api_enabled_clients = ""`, plan (only that variable changes), apply. Nothing is deleted. Jaco's bookings, holds and payments stay in the database and come back when it's switched on again.

What guests see while it's off: the website can't search or book, and the portal can't sign in. Holds already taken stay in Smoobu until switched back on, because hold expiry skips a disabled business. So switch off for hours, not days; release any open hold by hand in Smoobu if it must stay off longer.

In an emergency, without Terraform: in the AWS console, edit the `BOOKING_API_ENABLED_CLIENTS` variable on the booking Lambdas (booking API, webhooks, hold expiry, payment reconciliation) and clear it. Then make the same change in the tfvars, so the next apply doesn't undo it.

## Undoing a change

| Change | How to undo | Kalawala affected? |
| --- | --- | --- |
| Code deploy | Revert the merge on `main`; the deploy workflow redeploys | No: every change is gated by the 34 golden snapshots |
| Migration | Never rolled back. Migrations only add. Fix forward with a new migration | No |
| Migration 0032 (per-client unique rules) | Not undoable. From then on, **never deploy code older than 8d712f4** | - |
| Terraform | Re-apply the previous tfvars from `main` | Only if the plan touched a Kalawala resource, which the review must refuse |
| Switching Jaco on | Switch it off (above) | No |

Before any production migration: take an RDS snapshot.

## Alarms

Both businesses share one set of alarms (`infra/cloudwatch.tf`, `availability_watchdog.tf`, `listing_sync_alerts.tf`). They run in the same Lambdas and log groups, the alarms count alert lines whatever business wrote them, and the scheduled jobs run once per business. A separate set for Jaco would cost about $3 a month and catch nothing more.

The email says which alarm fired, not for which business. Every alert line carries `client` (absent means Kalawala). To see it, in CloudWatch Logs Insights, across the four booking Lambda log groups:

```text
fields @timestamp, client, alertName, errorCode, route, bookingSessionId
| filter eventType = "operational_alert"
| sort @timestamp desc
| limit 50
```

### Money taken that didn't become a booking (Tilopay)

This raises **booking state transition failed** with one of these `errorCode` values:

| `errorCode` | What happened | What to do |
| --- | --- | --- |
| `tilopay_paid_after_hold_released` | The guest paid after the hold ended. Not confirmed, because the dates may be someone else's now; the payment is `refund_flagged` | Check Smoobu. If the dates are still free, confirm the booking by hand; otherwise refund in Tilopay's panel and tell the guest |
| `tilopay_approved_payment_rejected` | Tilopay reports an approval with the wrong amount, currency or mode (test or live) | Compare the log line's `expected` and `reported`. A test payment on a live setup: ignore. Anything else: check Tilopay's panel before acting |
| `tilopay_multiple_approved_payments` | The guest paid twice (two tabs). One payment confirmed the booking | Refund the other in Tilopay's panel |

Refunds are always manual, in Tilopay's panel (or PayPal's, for Kalawala).
