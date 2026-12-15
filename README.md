# Booking server

The booking engine behind Reservas Kalawala and, once switched on, Jaco Vacation: search, holds, card payments (PayPal for Kalawala, Tilopay for Jaco), bank-deposit bookings, the guest portal and the Smoobu sync. One AWS deployment serves every business; production deploys from this repository only.

| Folder | What's in it |
| --- | --- |
| `booking-api/` | The TypeScript Lambda API, its migrations and tests. Start with its `README.md` |
| `infra/` | Terraform for AWS: API Gateway, Lambdas, RDS, alarms, secrets, SES |
| `docs/own_booking_engine/` | The engine: API contract (`api_contract.md`), data model, local development, deploys, observability |
| `docs/multi-client/` | Serving more than one business: the plan, the setup handoffs, and the [runbook](docs/multi-client/RUNBOOK.md) |
| `scripts/` | Repository scripts |
| `.github/workflows/` | CI, and the backend deploy (migrations first, then code) |

## Rules that keep Kalawala safe

- Kalawala's behaviour doesn't change. The golden snapshots in `booking-api/src/kalawalaGolden.test.ts` must pass unchanged; never update one to make a test pass.
- A new business is served only once listed in `BOOKING_API_ENABLED_CLIENTS`.
- Migrations only add. An enum value goes in its own migration.
- Terraform plans for production must show additions only; apply from `main`.
- No secrets in git or logs.

## Running the tests

```powershell
cd booking-api; npm ci; npx jest
```

The Postgres suites (`*.pg.test.ts`) run against a scratch database when `ISOLATION_DATABASE_URL` is set; see `booking-api/README.md`.
