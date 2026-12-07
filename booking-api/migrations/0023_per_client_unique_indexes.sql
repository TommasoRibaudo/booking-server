-- Multi-client support, step 4a (docs/multi-client/plan.md).
--
-- Adds a per-client version of every unique index that can clash between
-- clients. The global indexes stay for now:
--   - The deployed code's `on conflict (scope, idempotency_key)` and
--     `on conflict (day, path, ...)` targets need them. Dropping them in the
--     same deploy would break holds and pageviews on a code rollback.
--   - Today they are stricter than the per-client ones, so every Kalawala write
--     that succeeds now still succeeds.
-- Step 4b switches the conflict targets to these indexes; a later migration
-- then drops the global ones before a second client goes live.
--
-- All tables are small, so a plain (non-concurrent) build holds the write
-- lock for milliseconds. lock_timeout makes the migration fail fast rather
-- than queue behind a long transaction.
set local lock_timeout = '5s';

create unique index properties_client_smoobu_apartment_uidx
  on properties (client_id, smoobu_apartment_id);
create unique index properties_client_canonical_slug_uidx
  on properties (client_id, canonical_slug);
create unique index properties_client_english_slug_uidx
  on properties (client_id, english_slug);
create unique index properties_client_spanish_slug_uidx
  on properties (client_id, spanish_slug);

create unique index holds_client_smoobu_reservation_uidx
  on holds (client_id, smoobu_reservation_id);

create unique index webhook_events_client_provider_dedupe_uidx
  on webhook_events (client_id, provider, dedupe_key);
create unique index webhook_events_client_provider_external_uidx
  on webhook_events (client_id, provider, external_event_id)
  where external_event_id is not null;

create unique index idempotency_keys_client_scope_key_uidx
  on idempotency_keys (client_id, scope, idempotency_key);

create unique index site_pageview_counts_client_bucket_uidx
  on site_pageview_counts (client_id, day, path, language, device_category, referrer_category);
