-- Multi-client step 4b, second half (docs/multi-client/plan.md): the unique
-- rules that could make one client's write fail because of another client's
-- row become per client.
--
-- DEPLOY ORDER: only after the code with per-client conflict targets
-- (8d712f4, deployed 2026-12-12) has run in production for a few days. Code
-- older than that uses `on conflict (scope, idempotency_key)` and
-- `on conflict (day, path, ...)`, which need the global rules dropped here:
-- once this is applied, never roll the code back past 8d712f4.
--
-- Each global rule already has its per-client twin from 0023, which is no
-- looser for a single client, so every write Kalawala makes today behaves the
-- same. Nothing is rebuilt: indexes are dropped, and the pageview primary key
-- is re-pointed at the per-client index that already exists.
--
-- Kept on purpose:
--   - properties: smoobu_apartment_id and the slugs. Smoobu ids are unique
--     across Smoobu, and the slug rules (0027) can't produce the same slug for
--     two clients, so the global rules can't block a valid row; they catch a
--     home onboarded to the wrong client.
--   - holds.smoobu_reservation_id: unique across Smoobu for the same reason.
--   - payments: PayPal ids are unique across PayPal; Tilopay's are per client
--     already (0031).
set local lock_timeout = '5s';

-- Idempotency keys: the conflict target is (client_id, scope, idempotency_key).
drop index if exists idempotency_keys_scope_key_uidx;

-- Webhook events: two businesses' Smoobu accounts may send the same event id.
-- Inserts use a bare `on conflict do nothing`, which any unique rule satisfies.
drop index if exists webhook_events_provider_dedupe_uidx;
drop index if exists webhook_events_provider_external_uidx;

-- Pageview counts: the conflict target is the per-client bucket. The primary
-- key moves onto the per-client unique index from 0023 (no rebuild; the index
-- is renamed to the primary key's name).
alter table site_pageview_counts drop constraint site_pageview_counts_pk;
alter table site_pageview_counts
  add constraint site_pageview_counts_pk primary key using index site_pageview_counts_client_bucket_uidx;
