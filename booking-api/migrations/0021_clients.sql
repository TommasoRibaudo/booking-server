-- Multi-client support, step 3 (docs/multi-client/plan.md).
--
-- One row per business served by this API. The settings themselves live in
-- code (src/clients/<id>/); this table exists so every client-scoped row can
-- carry a foreign key to a real client.
--
-- Kalawala is seeded active. Other clients are added inactive and switched on
-- only after they have been tested end to end.
--
-- Every migration in a deploy runs in one transaction, so this lock_timeout
-- also covers 0022: if a table is busy, the migration fails fast and the
-- deploy stops before the new code ships, instead of live requests queueing
-- behind a waiting ALTER TABLE.
set local lock_timeout = '5s';

create table clients (
  id text primary key,
  name text not null,
  active boolean not null default false,
  created_at timestamptz not null default now(),

  constraint clients_id_format check (id ~ '^[a-z][a-z0-9-]{1,39}$')
);

insert into clients (id, name, active)
values ('kalawala', 'Kalawala', true)
on conflict (id) do nothing;
