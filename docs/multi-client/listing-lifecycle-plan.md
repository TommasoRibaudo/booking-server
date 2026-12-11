# Plan: Smoobu-driven listings, and multi-unit properties

Status: steps 1–5 built and deployed to production (2026-12-10); steps 6–7 open. See [HANDOFF-listing-lifecycle.md](HANDOFF-listing-lifecycle.md). Covers the Jaco addendum (parent/child units, "bookable flag") and the general problem it came from.

**Operating model (decided 2026-12-10):** the client's only control is Smoobu. To take a home off the market they **delete the listing in Smoobu**; to bring it back they **add it again**. There is no staff UI and no pause button. The booking server and the websites must follow Smoobu on their own.

Hard rule, unchanged: **Kalawala's behaviour, URLs, data and availability must not change.** Everything below is a no-op for Kalawala as long as all its homes stay in Smoobu, which they are today.

## 1. The problem today

| What | Where | Effect |
|---|---|---|
| The list of homes is TypeScript | `src/clients/kalawala/properties.ts` | Any change is a code change plus a deploy |
| The `properties` table and `is_active` exist | migrations 0002, 0010, 0020 | Nothing reads them. The table only backs foreign keys |
| Search sends every catalog id to Smoobu in one call | `search.ts:96` | One apartment deleted in Smoobu can fail every search (section 5: the rates endpoint fails the whole request on an unknown id) |
| The website hard-codes each home | `kalawala-web`: `routes.config.ts`, `utils/constants.ts`, `i18n/content/listings.ts`, one static page per home | The site keeps selling a home that no longer exists in Smoobu |

## 2. Design

### 2.1 What the server keeps, and what Smoobu decides

| Owned by | What |
|---|---|
| **Smoobu** (the client) | Whether a home exists: in Smoobu's apartment list = live, not in it = off the market. Prices, availability, minimum stays, as today |
| **The `properties` table** (us) | The home's permanent identity: our property id, slug and URLs, which website page it has, display name, capacity, thumbnail, amenities, parent complex, and **which Smoobu apartment it is linked to right now** |

A home's identity outlives its Smoobu apartment. Deleting and re-adding in Smoobu produces a new apartment id; our home keeps its id, slug, page, SEO and booking history, and is re-linked to the new apartment.

The server reads the catalog from the database (scoped by `client_id`), not from TypeScript. The TypeScript list becomes seed data only, with a test that the seed equals it, so Kalawala's golden snapshots keep passing unchanged.

### 2.2 Link states, derived automatically

Replace the unused `is_active` with `smoobu_link`. Nobody sets it by hand; the sync (2.3) does.

| State | Meaning | Search / holds | Website |
|---|---|---|---|
| `live` | Its Smoobu apartment exists | normal | normal |
| `missing` | Its apartment is gone from Smoobu (deleted) | excluded; new holds refused with `409 property_not_bookable` | page stays up (it may come back): "not available for booking right now", no Book button; hidden from grids and search |
| `draft` | A Smoobu apartment we have never seen | not shown | not shown until we onboard it (2.5) |

Stored with it: `smoobu_apartment_id` (the last linked apartment; kept while missing, since Smoobu never reuses ids, and replaced on re-link), `smoobu_name` (the name it had when last linked), `missing_since`, `last_seen_at`, `display_order`.

Only `live` and `missing` live on `properties` rows. A `draft` has no slug or page yet, so step 2 records unknown Smoobu apartments in their own small table and a row is created only when we onboard it.

### 2.3 Smoobu sync

Per client, the server reads Smoobu's apartment list (`GET /api/apartments`: id and name) and compares it with the catalog.

- **When:** inline in search, with the list cached for 60 s per client (one extra Smoobu call per minute per client at most), plus a scheduled run every few minutes so changes are picked up even with no traffic.
- **Search only ever sends Smoobu apartment ids that are in the current list.** A deleted listing can't break search, even before the sync has marked it.
- **An apartment of ours disappears:** mark the home `missing`, clear its apartment id, alert us (with any upcoming website bookings on it, see 3.2).
- **A new apartment appears:**
  1. If its name matches the stored `smoobu_name` of exactly one `missing` home of the same client (normalised: case, spaces, brackets), **re-link it automatically**: the home becomes `live` again with the new apartment id, and we get a notice.
  2. Otherwise it becomes a `draft` and we get an alert to onboard it or link it by hand.
- **Renamed apartment:** same id, so nothing changes except the stored name.
- **Circuit breaker:** if the fetch fails, returns no apartments, or contains none of the client's live homes (wrong account, API trouble), the sync changes nothing and alerts instead. A fraction-based limit was dropped: a client with five homes that deletes two would have been blocked for good.

### 2.4 Holds and in-flight bookings

- Creating a hold or deposit hold checks the link state **fresh from the database and from Smoobu's current list**, not the cached catalog. A home deleted a second ago can't be newly booked.
- A guest who already holds the dates may **finish paying** (decided 2026-12-10). If the home was deleted in between, the promotion in Smoobu fails, the existing promotion-failure alert fires, and the refund or re-booking is manual.

### 2.5 New homes: one onboarding step, by us

Smoobu's API gives no photos and no copy, so a home never seen before can't publish itself. A `draft` stays invisible until we run one command (no UI):

```
npm run property -- status  jaco
npm run property -- onboard jaco <smoobuApartmentId> --slug CasaJenga --thumbnail <url> [--name ...] [--capacity 4] [--amenities "wifi:100Mbps WiFi,ac,pet"] [--dry-run]
npm run property -- link    jaco <slug> <smoobuApartmentId> [--dry-run]
```

- `onboard` fills the name (Smoobu's, without its `[XYZ]` prefix), capacity and amenities from Smoobu's apartment details unless given. It refuses a listing whose name matches a missing home, pointing to `link`, so a re-add never becomes a second page.
- `link` fixes a re-add that didn't auto-link (renamed on re-add, or ambiguous). It refuses to move a home off a listing that is still in Smoobu.
- Slugs are letters and digits (they become the page URL; the Spanish page is `<slug>ES`), and unique across clients.
- `--parent` comes with step 5.
- The database is private, so the command invokes the `property-admin` Lambda in the VPC (`infra/property_admin.tf`, code deployed by CI with the workers). It needs the AWS CLI signed in. Changes are logged as `property_admin_change`; API instances pick them up within a minute.

### 2.6 Websites follow the catalog

New public endpoint: `GET /api/properties` (and `/api/c/:client/properties`), cached for 60 s. It returns, for every non-draft home: slug, name, capacity, thumbnail, amenities, `bookable` (true when live), `parentSlug`, `unitSlugs`.

Built in step 4 (`booking-api/src/propertyList.ts`):

```json
{ "properties": [
  { "propertyId": "…", "slug": "Geco", "name": "Casa Geco", "guestCapacity": 5,
    "thumbnailUrl": "https://…", "amenities": [{ "code": "wifi", "label": "100Mbps WiFi" }],
    "petFriendly": true, "bookable": true, "parentSlug": null, "unitSlugs": [] } ] }
```

- Order is the catalog's display order. Deleted homes stay listed with `bookable: false`, so their pages stay up.
- `bookable` follows Smoobu the same way search does: false as soon as Smoobu's list (cached 60 s) lacks the listing, even before the sync has written.
- If Smoobu or the database can't be read, it answers from the catalog it has; it never fails because of them.
- `Cache-Control: public, max-age=60`. CORS: each client's own origins.
- `parentSlug` / `unitSlugs` are `null` / `[]` until step 5.

- **Kalawala site:** grids, the booking page and every Book button read `bookable`. A static listing page whose home isn't bookable shows "not available for booking right now" and suggests similar homes. It stays at the same URL, so it comes back as it was when the home is re-added. Its hard-coded copy stays.
- **Jaco Astro site:** listing pages generated from this endpoint at build time (so a newly onboarded home appears at the next build), `bookable` read at runtime (so a deletion or re-add shows within a minute, no rebuild).

## 3. What deleting in Smoobu does outside our system

This comes from Smoobu's own documentation (section 6) and the client has to know it. Our system can't change it, only report it.

1. **Smoobu removes the home's future bookings when the listing is deleted; Airbnb and Booking.com keep them.** Guests still arrive, but nothing in Smoobu shows them. Our website bookings survive in our database, and the sync alert lists them. Channel bookings we can't see at all.
2. **Deleting in Smoobu does not take the listing off Airbnb or VRBO.** It only stops the sync. A listing left live on a channel with no sync can be booked during the lease. The client must also unlist it on Airbnb and deactivate it on VRBO (or disconnect and unlist).
3. **A re-added listing is a new Smoobu apartment.** Its channel mapping, prices and rules have to be set up again in Smoobu, and its group link too if it is part of a complex (4.5).

**Recommendation to give the client:** before deleting a listing in Smoobu, check that it has no upcoming bookings, and unlist it on Airbnb/VRBO. If it has bookings, block the dates instead of deleting. On our side the website follows automatically either way.

## 4. Parent/child properties (Villas Colibri)

### 4.1 Data

`properties.parent_property_id uuid null references properties(id)`, same client, one level deep, enforced by a check plus a trigger. Villas Colibri is the parent; Casas Colibri 01–04 are its units. Kalawala has none. The link is between our property ids, so it survives a delete and re-add in Smoobu.

### 4.2 The rule

- Booking the **complex** takes the complex and all its units.
- Booking a **unit** takes that unit and the complex, not its siblings.
- If any unit is `missing` (deleted, e.g. leased long term), the complex as a whole isn't bookable. The other units still are.

### 4.3 Enforced by the database

The existing exclusion constraint is per `property_id`. Add an inventory-claims table:

```sql
create table hold_inventory_claims (
  hold_id uuid not null references holds(id) on delete cascade,
  inventory_key uuid not null,           -- a unit's property id
  stay daterange not null,
  active boolean not null,               -- mirrors the hold's status
  client_id text not null references clients(id),
  exclude using gist (inventory_key with =, stay with &&) where (active)
);
```

Each hold claims, in the same transaction that inserts it: a unit or standalone home claims its own id; a complex claims all its units' ids. So complex vs unit collide, complex vs complex collide, siblings don't. Postgres decides races atomically: one of two concurrent requests gets `23P01` and the existing "dates just taken" path (`holds.ts:1888`). The current per-property constraint stays, so Kalawala is unchanged. Claims follow the hold's status in the statements that already update `holds`.

When a unit is added to a complex, every live or converted hold on the complex gets a claim for the new unit in the same transaction (refused if it overlaps a booking on that unit). Removing a unit recalculates claims.

Built in step 5 (migration 0026) with one change from the sketch above: the claims are written by triggers on `holds` (after insert, and after any change of status or dates), not by each statement in `holds.ts`. Every path that changes a hold, the expiry sweep included, keeps the claims in step without knowing about them. Only homes in a family claim; Kalawala's holds write no claim rows. Joining or leaving a complex (`npm run property -- set-parent`) moves existing claims in the same statement, and is refused if the unit and the complex are booked on overlapping nights.

### 4.4 Availability and calendar

- A unit is available only if the complex is too; the complex only if all units are. The server asks Smoobu about the whole family and combines the answers. Prices come from the property asked about.
- Calendar cache invalidation cascades to the whole family.
- As built: search counts a relative as taken only when Smoobu leaves it out of `availableApartments` *without* an error message. A unit refused for its own rule (too many guests, minimum stay) doesn't hide the complex. **To confirm in the live tests:** that Smoobu reports a booked apartment that way.
- The calendar asks Smoobu for the home and its relatives in one rates call and closes a night when any relative is unavailable.

### 4.5 Smoobu groups

Smoobu's "Group accommodations" already applies this rule and pushes the closures to every connected channel (section 6). So:

- Set up Villas Colibri as the main unit and Casas Colibri 01–04 as its sub-units in Smoobu, before mapping them on the channels.
- The server creates one Smoobu block, on the property booked, as today. Smoobu blocks the rest of the family on the channels.
- The API doesn't expose the grouping, so the server keeps its own (4.1) and cross-checks it against the `related` array on Smoobu bookings. A mismatch is alerted. This matters most after a re-add, when the client must redo the group link in Smoobu.
- **Fallback, only if the live tests show Smoobu doesn't block the family on the channels:** the server creates a block per family member, tracked in a `hold_smoobu_blocks` table. Not planned unless needed.

### 4.6 Tests

- Real-Postgres concurrency tests (as `clientIsolation.pg.test.ts`): complex vs unit at the same instant, many times, exactly one succeeds; unit vs sibling both succeed; complex vs complex; expiry releases every claim.
- Search and calendar: a unit is unavailable when the complex is booked and vice versa; the complex is unavailable when a unit is missing.
- Sync: deletion → missing → excluded; re-add with the same name → re-linked with the same slug and history; re-add renamed → draft; circuit breaker; a hold refused right after deletion; a hold already in progress finishes.
- Kalawala golden snapshots unchanged at every step.

## 5. Edge cases

1. **Deleted, no bookings.** Gone from search on the next search (the 60 s list), marked `missing`, website shows it unavailable. No action needed from anyone.
2. **Deleted with upcoming bookings.** As above, plus an alert listing our website bookings on it. Smoobu has dropped them and the channels still hold theirs (section 3).
3. **Deleted during a checkout.** With only a quote: the hold is refused, nothing charged. Already holding: the guest finishes paying, the Smoobu step fails, staff are alerted, manual follow-up.
4. **Re-added with the same name.** Re-linked automatically: same page, same URL, bookable again within a minute. We get a notice.
5. **Re-added with a different name.** Becomes a draft and stays offline; we link it with one command.
6. **Two missing homes with the same name** (e.g. "Casa 1" in two complexes). Ambiguous, so never auto-linked; we link by hand.
7. **A brand-new home.** Draft, invisible, alert; we onboard it with one command (slug, thumbnail, page).
8. **Smoobu down or returns a broken list.** Circuit breaker: nothing changes, alert.
9. **A unit of the complex deleted (leased).** The unit is missing, so the complex isn't bookable as a whole; the other units still are.
10. **The complex itself deleted.** Smoobu makes the units standalone. Our link stays, so the server still blocks units against any complex booking we hold (the safe direction). The complex is missing, and the alert asks for the Smoobu group to be redone on re-add.
11. **Re-added but the Smoobu group not redone.** The `related` cross-check alerts: the channels aren't protected until it is fixed in Smoobu.
12. **Deleted and re-added within a minute.** The 60 s list may never see the gap. If the new id differs, the sync re-links on its next pass; until then search may briefly omit the home.
13. **Old guest emails for a deleted home.** Portal and reservation pages keep working (they read our DB); the listing link shows the "not available" page.

## 6. What Smoobu does (researched 2026-12-10)

From docs.smoobu.com and the Smoobu help center. "Documented" means stated there; "inferred" or "unknown" means it still needs a live test or Smoobu support.

| Question | Answer | Confidence |
|---|---|---|
| Main/sub-unit ("Group accommodations") | Main booked → all subs blocked. Sub booked → main blocked. Two levels only | Documented |
| Do siblings block each other? | No | Inferred (Smoobu's own example), high confidence |
| Does it reach Airbnb, Booking.com, VRBO? | Yes: blocks "push out to every connected channel", whatever the booking's source | Documented in general; VRBO not named |
| API exposes the grouping? | No. `GET /api/apartments` returns only `id` and `name`. Bookings carry a `related` array; `getBookings` has `includeRelated` | Documented |
| `checkApartmentAvailability` / rates respect groups? | Not stated | **Unknown: test** |
| Unknown apartment id in `checkApartmentAvailability`? | Not stated. `/api/rates` fails the whole request with HTTP 500 "Apartment not found for this user"; availability likely does too | **Unknown: test** |
| Deleting an apartment | Permanent, no restore. **Removes its future bookings from Smoobu while the channels keep them** | Documented |
| Webhook when an apartment is created or deleted? | None, hence the polling sync | Documented |
| Longest blocked period | Not stated | Unknown: ask Smoobu support |
| Pause/unlist on Airbnb or VRBO from Smoobu? | No. Unlist on Airbnb or deactivate on VRBO in their own dashboards. Disconnecting only stops syncing | Inferred |

### Live tests before Jaco launches (Jaco's account, a test apartment)

1. Book or block the main unit, then call `checkApartmentAvailability` and `/api/rates` for a sub-unit and for a sibling.
2. Call `checkApartmentAvailability` with a made-up apartment id: HTTP error, or an `errorMessages` entry?
3. Create our blocked reservation on a sub-unit whose main unit is booked: accepted or refused?
4. Delete the test apartment: it disappears from `/api/apartments`. Re-add it with the same name: new id, and the sync re-links it.

Sources: https://docs.smoobu.com/, https://support.smoobu.com/hc/en-us/articles/360009775720, https://support.smoobu.com/hc/en-us/articles/360016016279, https://support.smoobu.com/hc/en-us/articles/5648014408722, https://www.smoobu.com/en/guides/airbnb/remove-listing/

## 7. Order of work (one PR and one deploy each)

1. **DB-backed catalog.** Migration 0024: `smoobu_link`, `smoobu_name`, `missing_since`, `last_seen_at`, `display_order`; Kalawala rows `live` and set to exactly the built-in list. Server reads the catalog from the DB (`propertyCatalogStore.ts`), cached 60 s per instance; a failed read keeps the last catalog or the built-in list. No behaviour change, proven by the golden snapshots. `is_active` stays until a later migration drops it.
   - Known limit, fixed in step 2: the calendar route didn't open the database. In step 2 it does (Lambda and dev server only; tests pass their own catalog), and a failure to open it keeps the calendar on the catalog it has.
2. **Smoobu sync.** The 60 s apartment list in search, the scheduled sync, auto re-link by name, drafts, circuit breaker, alerts. Holds check the link fresh.
   - Built as `smoobuApartments.ts` (list, cached 60 s), `propertySync.ts` (plan + apply + alerts), migration 0025 (`smoobu_unmapped_apartments`), `infra/listing_sync_alerts.tf` (one alarm per sync event, emailed through the existing SNS topic).
   - The sync runs inside search and calendar requests when Smoobu's list changed since that instance last synced, and on every watchdog run (10 min). Writes are conditional, so concurrent instances apply and alert each change once.
   - Search and calendar consult Smoobu's list only where the catalog is database-backed; tests without a catalog repository behave exactly as before.
3. **Onboard/link command** (2.5).
4. **`GET /properties`** and the Kalawala site reading it (kalawala-web PR).
5. **Parent/child:** column, claims table and constraint, claim backfill, combined availability, cache cascade, group cross-check, concurrency tests.
6. **Jaco's homes** onboarded with Villas Colibri as parent and 01–04 as units, the same group set up in Jaco's Smoobu, and the live tests in section 6.
7. *(Only if those tests require it)* server-side blocks per family member.

Steps 1–4 make "delete it in Smoobu" safe for both clients and can ship before Jaco. Steps 5–6 are for Jaco.
