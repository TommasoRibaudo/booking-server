-- Multi-client support, step 3 (docs/multi-client/plan.md).
--
-- Tags every row the API writes with the client it belongs to. Existing rows,
-- and rows written by code that does not know about clients yet, get
-- 'kalawala' from the default. That makes this safe to roll back from: the
-- previous Lambda package keeps writing valid Kalawala rows on this schema.
--
-- On Postgres 11+ adding a column with a constant default changes only the
-- catalog (no table rewrite). The foreign key check scans each table once;
-- they are all small. lock_timeout is set in 0021 for the whole transaction.
--
-- Not tagged: audit_log, booking_state_transitions, portal_login_attempts and
-- provider_reconciliation_runs, which nothing writes today. They get a
-- client_id when code starts using them.
--
-- Uniqueness stays global here. 0023 (step 4) replaces the global uniques
-- with per-client ones.

alter table properties
  add column client_id text not null default 'kalawala' references clients(id);

alter table booking_sessions
  add column client_id text not null default 'kalawala' references clients(id);

alter table holds
  add column client_id text not null default 'kalawala' references clients(id);

alter table payments
  add column client_id text not null default 'kalawala' references clients(id);

alter table webhook_events
  add column client_id text not null default 'kalawala' references clients(id);

alter table idempotency_keys
  add column client_id text not null default 'kalawala' references clients(id);

alter table portal_sessions
  add column client_id text not null default 'kalawala' references clients(id);

alter table site_pageview_counts
  add column client_id text not null default 'kalawala' references clients(id);
