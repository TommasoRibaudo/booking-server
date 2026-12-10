-- Smoobu-driven listings, step 2 (docs/multi-client/listing-lifecycle-plan.md).
--
-- Apartments that exist in a client's Smoobu account but match no home in the
-- properties table: a brand-new listing, or a re-added one whose name didn't
-- match the home it used to be. They are never published on their own. The
-- Smoobu sync (propertySync.ts) records them here, raises one alert when it
-- first sees each, and deletes the row once the apartment is linked to a home
-- or disappears from Smoobu.
--
-- Additive only: nothing in the previous package reads or writes this table.
set local lock_timeout = '5s';

create table smoobu_unmapped_apartments (
  client_id text not null references clients(id),
  smoobu_apartment_id integer not null,
  smoobu_name text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (client_id, smoobu_apartment_id)
);
