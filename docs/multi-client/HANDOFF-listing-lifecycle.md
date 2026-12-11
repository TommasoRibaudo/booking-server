# Handoff: listing removal, multi-unit properties and the "bookable flag" (Jaco addendum)

For: whoever wrote "Addendum for the Jaco client: multi-unit properties and bookable flag".
Date: 2026-12-10. Repository: `booking-server`. Full design and reasoning: [listing-lifecycle-plan.md](listing-lifecycle-plan.md).

## 1. What was asked, and what was decided

The work started from one question: *if a listing is removed in Smoobu, does the system handle it gracefully?* It did not. The homes were hard-coded in TypeScript, so a deleted Smoobu apartment would have made **every** search fail (Smoobu's rates endpoint fails the whole request on an unknown id).

The addendum asked for two things. Here is what became of each:

| Addendum item | Outcome |
|---|---|
| **1. Parent/child (Villas Colibri + Casas Colibri 01–04)** | Built as specified, enforced by Postgres. See section 3. |
| **2. Per-property bookable flag** | **Replaced by a different operating model, decided with the owner:** the client's only control is Smoobu. To take a home off the market (e.g. a long-term lease) they **delete the listing in Smoobu**; to bring it back they **add it again**. There is no staff UI and no flag to toggle. The server notices within a minute and stops selling the home, including on direct links (`409 property_not_bookable`). This covers the "window before the Smoobu block exists" that the flag was meant to protect. |

Other decisions:
- A guest who **already holds** the dates when a home is deleted may finish paying. The Smoobu step then fails, the existing alert fires, and the refund or rebooking is manual.
- **Kalawala's behaviour must not change.** It hasn't: its homes are all live in Smoobu and in no complex, and the golden snapshot tests are unchanged at every step.

## 2. How "delete in Smoobu" works now (live in production)

- The catalog of homes is now in Postgres (`properties`, per `client_id`), no longer TypeScript.
- **Sync:** the server reads Smoobu's apartment list (cached 60 s per client) inside search and calendar requests, and on the 10-minute watchdog.
  - Apartment gone → home marked `missing`, removed from search, holds refused, alert emailed (listing any upcoming website bookings on it).
  - Apartment re-added with the **same name** → re-linked automatically: same slug, URL, page and history. A notice is emailed.
  - Re-added under a **different name**, or a brand-new apartment → recorded as unmapped, stays invisible, alert emailed. We link or onboard it with one command (below).
  - **Circuit breaker:** an empty list, a failed fetch, or a list containing none of the client's live homes changes nothing and alerts instead.
- Search only ever sends Smoobu ids that are in its current list, so a deleted listing can no longer break search.
- **Admin command** (no UI; invokes the `property-admin` Lambda in the VPC, needs the AWS CLI signed in):

  ```
  npm run property -- status     <client>
  npm run property -- onboard    <client> <smoobuApartmentId> --slug <Slug> --thumbnail <url> [--parent <Slug>]
  npm run property -- link       <client> <slug> <smoobuApartmentId>
  npm run property -- set-parent <client> <unitSlug> <parentSlug|none>
  ```
- **Public endpoint for websites:** `GET /api/properties` (other clients: `/api/c/<client>/properties`). It lists every home with `bookable`, `parentSlug` and `unitSlugs`, and is cached 60 s. Deleted homes stay listed with `bookable: false`, so their pages can stay up.

## 3. Parent/child, as built

- `properties.parent_property_id`: same client, one level deep, enforced by a check and a trigger.
- **The rule:**
  - booking the complex takes the complex and all its units;
  - booking a unit takes the unit and the complex, not its siblings;
  - if a unit is deleted in Smoobu (leased), the complex as a whole is not bookable, but the other units still are.
- **Holds:** a `hold_inventory_claims` table with an exclusion constraint. Triggers on `holds` write one claim per unit the hold occupies, so every path that changes a hold, the expiry sweep included, keeps claims in step. Concurrent complex-vs-unit requests: Postgres lets exactly one win and the other gets the normal "dates just taken" response. The test runs that race 25 times. Kalawala's holds write no claims.
- **Search and calendar** ask Smoobu about the whole family in one call and combine the answers. Calendar cache invalidation cascades to the family.
- **Joining or leaving a complex** (`set-parent`) moves existing claims in the same statement. It is refused if the unit and the complex are already booked on overlapping nights.

## 4. The Smoobu questions in the addendum

| Question | Answer (from docs.smoobu.com and the Smoobu help center) |
|---|---|
| Does Main/Sub-unit ("Group accommodations") link calendars? | Yes. Main booked → all subs blocked; sub booked → main blocked; siblings don't block each other. Two levels only. |
| Does it reach Airbnb / Booking.com / VRBO? | Documented: blocks "push out to every connected channel", whatever the booking source. VRBO isn't named specifically. **Still to confirm in a live test.** |
| Does the API expose the grouping? | No. `GET /api/apartments` returns only id and name. Bookings carry a `related` array. So the server keeps its own parent/child link (section 3) and **does not** rely on Smoobu for it. |
| Longest blocked period allowed | Not documented. **Ask Smoobu support.** Less important now that leases are handled by deleting the listing. |
| Can a listing be paused/unlisted on Airbnb/VRBO from Smoobu? | No. Unlist on Airbnb or deactivate on VRBO in their own dashboards. Deleting in Smoobu only stops the sync. |

**What the client must know before deleting a listing in Smoobu:**
- Smoobu also deletes its **future bookings**, while Airbnb and Booking.com keep theirs, so guests still arrive.
- The listing stays live on the channels unless it is unlisted there too.
- A re-added listing is a new Smoobu apartment: the channel mapping, prices, rules and its group link have to be redone in Smoobu.
- Advice: check for upcoming bookings first, and if there are any, block the dates instead of deleting.

## 5. What shipped

All deployed to production on 2026-12-10. Every deploy's post-deploy smoke test passed 5/5.

| Step | PR | Migration |
|---|---|---|
| 1. Catalog read from Postgres | #13 | 0024 |
| 2. Smoobu sync, alerts (`infra/listing_sync_alerts.tf`) | #14 | 0025 |
| 3. `npm run property` + `property-admin` Lambda | #15 | — |
| 4. `GET /api/properties` | #16, then #17 (#16 had been merged into the wrong base) | — |
| 5. Parent/child + inventory claims | #18 | 0026 |

Tests: 793 pass, including the real-Postgres concurrency suites (`propertyFamilies.pg.test.ts`, `propertyAdmin.pg.test.ts`).

## 6. Still open

1. **Onboard Jaco's homes (step 6).**
   - In Smoobu: Villas Colibri as the main unit and Casas Colibri 01–04 as sub-units, set up before mapping them on the channels.
   - Then `onboard` each home, with `--parent VillasColibri` on the units.
2. **Live tests on Jaco's Smoobu account**, before launch:
   - a booked apartment must be left out of `availableApartments` **without** an `errorMessages` entry; search assumes this to hide relatives;
   - the group must block the family on the channels;
   - call `checkApartmentAvailability` with an unknown apartment id and see what it returns;
   - delete and re-add a test apartment, and check that it re-links.
3. **Not built, from the plan:**
   - the cross-check of our parent/child links against Smoobu's `related` array, which would alert when the group was not redone after a re-add;
   - server-side blocks on every family member, only needed if the live test shows Smoobu doesn't block the channels.
4. **Websites.**
   - Kalawala's site still hard-codes its homes. It should read `GET /api/properties` for `bookable` (prompt written: [PROMPT-kalawala-web-properties.md](PROMPT-kalawala-web-properties.md)).
   - Jaco's site should generate its listing pages from the same endpoint.
   - Until then the server already refuses deleted homes. The site just keeps showing their pages with a Book button that fails.
5. **Ask Smoobu support:** the longest blocked period allowed.
