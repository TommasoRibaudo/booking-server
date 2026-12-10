-- Smoobu-driven listings, step 1 (docs/multi-client/listing-lifecycle-plan.md).
--
-- The properties table becomes the catalog the server reads. Until now it only
-- backed foreign keys, and its Kalawala rows had drifted from the TypeScript
-- list the server actually used (e.g. "Areka" here, "Casa Areka" in code;
-- Delfin marked pet friendly here but not in code). This migration:
--
-- 1. adds the columns that track each home's link to its Smoobu apartment:
--    - smoobu_link: 'live' while the apartment exists in Smoobu, 'missing'
--      once it has been deleted there. Set by the Smoobu sync (step 2), never
--      by hand. Every existing row is 'live'.
--    - smoobu_name: the apartment's name in Smoobu when last linked. Used to
--      re-link a listing that is deleted and added again (new Smoobu id).
--    - missing_since / last_seen_at: when the sync last saw it, and since when
--      it has been gone.
--    - display_order: the order the server lists homes in (search sends
--      Smoobu the ids in this order).
-- 2. sets Kalawala's rows to exactly what src/clients/kalawala/properties.ts
--    holds, so reading the catalog from here changes nothing.
--    clientIsolation.pg.test.ts checks the two stay identical.
--
-- is_active stays for now: nothing reads it, and dropping it would break a
-- rollback to the previous package. A later migration removes it.
--
-- Additive only: the previous Lambda package never reads these columns.
set local lock_timeout = '5s';

alter table properties
  add column smoobu_link text not null default 'live',
  add column smoobu_name text,
  add column missing_since timestamptz,
  add column last_seen_at timestamptz,
  add column display_order integer not null default 0,
  add constraint properties_smoobu_link_check check (smoobu_link in ('live', 'missing')),
  add constraint properties_missing_since_check check ((smoobu_link = 'missing') = (missing_since is not null));

update properties as p
set
  display_name_en = v.name,
  display_name_es = v.name,
  guest_capacity = v.guest_capacity,
  thumbnail_url = v.thumbnail_url,
  amenities = v.amenities,
  display_order = v.display_order,
  smoobu_name = v.smoobu_name,
  updated_at = now()
from (values
  ('b8a1f2e7-86d3-4c30-8f6a-8046a5f9a111'::uuid,
   301061,
   'Casa Geco',
   5,
   'https://drive.google.com/thumbnail?id=1tYQxiwEXhxhv2r0_mJQhXVAHOMrE0y_2&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"parking","label":"Private fenced parking"},{"code":"wifi","label":"100Mbps WiFi"},{"code":"pet","label":"Pet friendly"}]'::jsonb,
   1,
   'Geco'),
  ('d06f7d50-cbbe-4ec6-954c-3e0f9ac2f2e7'::uuid,
   301064,
   'Casa Rana',
   5,
   'https://drive.google.com/thumbnail?id=1UiGI8gFf6UR5kn8Eo30u457NX8NkP95X&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"parking","label":"Private fenced parking"},{"code":"wifi","label":"100Mbps WiFi"},{"code":"pet","label":"Pet friendly"}]'::jsonb,
   2,
   'Rana'),
  ('64dff2f1-f1cc-4b68-883e-ea3f43efc5a1'::uuid,
   301055,
   'Casa Tucano',
   5,
   'https://drive.google.com/thumbnail?id=10qvLOMLs4_JsBIF99igVeh4baDR7EB-Q&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"wifi","label":"100Mbps WiFi"},{"code":"parking","label":"Private unfenced parking"},{"code":"pet","label":"Pet friendly"}]'::jsonb,
   3,
   'Tucano'),
  ('a75f112f-5aa4-46a7-9f64-1a3b5f30b54c'::uuid,
   301058,
   'Casa Pappagallo',
   5,
   'https://drive.google.com/thumbnail?id=1owhxss4VVXLLJAQP1ByDyBMH_NwQsIuY&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"wifi","label":"100Mbps WiFi"},{"code":"parking","label":"Private unfenced parking"},{"code":"pet","label":"Pet friendly"}]'::jsonb,
   4,
   'Pappagallo'),
  ('8d7d5ed0-67a6-44fd-9d57-cb65b104e907'::uuid,
   1829402,
   'Villa Mar',
   2,
   'https://drive.google.com/thumbnail?id=1cl5zzeKajmxVv5_q9cH0cvYQkCRl6kCn&sz=w1000',
   '[{"code":"pool","label":"Private pool"},{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"parking","label":"Private unfenced parking"},{"code":"wifi","label":"100Mbps WiFi"}]'::jsonb,
   5,
   '[CHQ] Villa 3 Mar'),
  ('ec4b9d58-2cf8-4669-88b5-23b9d15c32f6'::uuid,
   1819085,
   'Villa Coral',
   2,
   'https://drive.google.com/thumbnail?id=1frKDGGLk1nJQQaxoxng6TgmUVzxTx08A&sz=w1000',
   '[{"code":"pool","label":"Private pool"},{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"parking","label":"Private unfenced parking"},{"code":"wifi","label":"100Mbps WiFi"}]'::jsonb,
   6,
   '[CHQ] Villa 2 Coral'),
  ('3548c2c7-f7b2-4d5f-8e6f-e01f717f4557'::uuid,
   1516846,
   'Casa Areka',
   2,
   'https://drive.google.com/thumbnail?id=1iHyOve78WkDNdTcQcUtKkiM8rXx2iRey&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"wifi","label":"WiFi"},{"code":"parking","label":"Private unfenced parking"}]'::jsonb,
   7,
   '[NMT]Areka'),
  ('cba02c24-e7e4-4898-a7d8-c7ae2277a8b1'::uuid,
   1516849,
   'Casa Plumeria',
   2,
   'https://drive.google.com/thumbnail?id=1b2x2aVIjqlSws4KePOS_NVb4NItGsra1&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"wifi","label":"WiFi"},{"code":"parking","label":"Private unfenced parking"}]'::jsonb,
   8,
   '[NMT]Plumeria'),
  ('c4ff5d9f-ef6d-43f8-8edc-41b0037215de'::uuid,
   1597723,
   'Casa Giulia',
   4,
   'https://drive.google.com/thumbnail?id=1e0esqkSBKBdT-F2kLg5PsyF46zEWtWQ8&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"2 A/C"},{"code":"wifi","label":"WiFi"},{"code":"parking","label":"Private unfenced parking"}]'::jsonb,
   9,
   '[NMT]Giulia'),
  ('bc2470e7-3f18-43e3-91eb-ac3bf3c82ca4'::uuid,
   2946826,
   'Casa Delfines',
   6,
   'https://drive.google.com/thumbnail?id=1ui0cNzHTb2WM-k59OkwnJXw77m0P7PPW&sz=w1000',
   '[{"code":"bath","label":"2 bathrooms"},{"code":"kitchen","label":"Private equipped kitchen"},{"code":"ac","label":"A/C"},{"code":"wifi","label":"100Mbps WiFi"},{"code":"parking","label":"Private fenced parking"}]'::jsonb,
   10,
   'Delfines'),
  ('d82e8c11-7b76-4061-bddf-df6256ac6b07'::uuid,
   3591242,
   'Casa Lirio',
   2,
   'https://drive.google.com/thumbnail?id=1a3HkaDeqSTwUOXsIBjwj84KrYqP6jPSL&sz=w1000',
   '[{"code":"bath","label":"Private equipped bathroom"},{"code":"kitchen","label":"Private equipped kitchenette"},{"code":"ac","label":"A/C"},{"code":"wifi","label":"WiFi"},{"code":"parking","label":"Private unfenced parking"}]'::jsonb,
   11,
   '[NMT] Lirio')
) as v (id, smoobu_apartment_id, name, guest_capacity, thumbnail_url, amenities, display_order, smoobu_name)
where p.id = v.id
  and p.client_id = 'kalawala'
  and p.smoobu_apartment_id = v.smoobu_apartment_id;

-- The update matches on id, client and Smoobu id. If any Kalawala row did not
-- match (a row missing or changed by hand in prod), stop the deploy here rather
-- than serve a catalog that differs from today's.
do $$
declare
  matched integer;
begin
  select count(*) into matched
  from properties
  where client_id = 'kalawala' and smoobu_name is not null;

  if matched <> 11 then
    raise exception 'migration 0024: expected 11 Kalawala properties to match the built-in list, found %', matched;
  end if;
end
$$;
