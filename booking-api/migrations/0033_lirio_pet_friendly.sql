-- Casa Lirio ([NMT] Lirio, Smoobu apartment 3591242) now accepts pets.
--
-- A home is pet friendly when its amenities carry the `pet` code
-- (isPetFriendly in src/propertyCatalog.ts): that drives the badge on the
-- booking card, the "travelling with a pet" filter and the hold check that
-- rejects a pet for any other home. Same entry as Casa Rana, Geco, Tucano and
-- Pappagallo. Lirio's own rules (max 1 pet, never left alone inside the house,
-- no fee) are shown on the website; the engine only records whether a pet comes.
--
-- Mirrors the Lirio entry in src/clients/kalawala/properties.ts. 0020 seeded
-- the row without the amenity; it is applied, so it stays as it is.
--
-- Idempotent: appends the amenity only when the row does not already have it.

update properties
set
  amenities = amenities || '[{"code":"pet","label":"Pet friendly"}]'::jsonb,
  updated_at = now()
where id = 'd82e8c11-7b76-4061-bddf-df6256ac6b07'
  and not amenities @> '[{"code":"pet"}]'::jsonb;
