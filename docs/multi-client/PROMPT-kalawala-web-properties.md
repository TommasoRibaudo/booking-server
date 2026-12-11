# Prompt: make the Reservas Kalawala website follow the booking engine's catalog

Paste everything below the line into an agent session opened in the `kalawala-web` repository.

---

You are working in `kalawala-web`, the React site for Reservas Kalawala (www.reservaskalawala.com). Read its `CLAUDE.md` first and follow it.

## Background

The booking engine is a separate repository, `booking-server` (sibling folder `../booking-server`; the API lives in `../booking-server/booking-api`). It no longer has a hard-coded list of homes:

- **The catalog is in Postgres and follows Smoobu.** The owner takes a home off the market by **deleting its listing in Smoobu**, and brings it back by adding it again. There is no staff UI.
- **Within about a minute of a deletion, the server:**
  - removes the home from search;
  - returns `404 property_not_bookable` from its calendar;
  - refuses new holds with `409 property_not_bookable`.
- **A re-add with the same name** gets the same slug back, and the home is bookable again.

The design is in `../booking-server/docs/multi-client/listing-lifecycle-plan.md` (sections 2.2, 2.6 and 5). Read it.

**The problem:** this website still hard-codes every home:
- `src/utils/constants.ts`: `homesSnippet`, `allHomesSnippet`, `allHomesSnippetES`, …;
- `src/routes.config.ts`: one route per listing;
- `src/i18n/content/listings.ts`;
- one static page per home under `src/pages/Listing/staticPages/`.

So after a deletion the site keeps showing the home in its grids, with Book buttons that then fail.

## The endpoint to use (live in production)

`GET {REACT_APP_BOOKING_API_BASE_URL}/api/properties`: no auth, CORS open to Kalawala's origins, `Cache-Control: public, max-age=60`.

```json
{ "properties": [
  { "propertyId": "b8a1f2e7-…", "slug": "Geco", "name": "Casa Geco", "guestCapacity": 5,
    "thumbnailUrl": "https://…", "amenities": [{ "code": "wifi", "label": "100Mbps WiFi" }],
    "petFriendly": true, "bookable": true, "parentSlug": null, "unitSlugs": [] } ] }
```

- **Order** is the display order.
- **Deleted homes stay in the list with `bookable: false`.** A brand-new Smoobu listing does not appear until staff onboard it.
- **The endpoint never fails because Smoobu or the database is down.** It answers from what it has. The site must still cope with a network failure.
- **Kalawala's slugs today:** Geco, Rana, Tucano, Pappagallo, VillaMar, VillaCoral, Areka, Plumeria, Giulia, Delfin, Lirio. Check them against the source of truth, `../booking-server/booking-api/src/clients/kalawala/properties.ts`. The site's own identifiers differ in places: Spanish pages use an `ES` suffix (e.g. `GecoES`), some names have spaces ("Villa Mar"), and the routing helpers `pathForLegacyId` and friends in `routes.config.ts` already bridge these. Map by slug and handle these cases explicitly.
- **`parentSlug` / `unitSlugs`** are always `null` / `[]` for Kalawala. They exist for another client (a complex and its units). Don't build UI for them, but don't break if they are set.

The server and its response shape are out of scope. Change only this repository. If something looks wrong on the server side, stop and report it instead. `kalawala-web/booking-api/` is not the live server: don't edit it for this task.

## What to build

1. **A small catalog service plus hook**, next to `src/services/BookingApi.service.ts`, using the same base URL. It fetches `/api/properties` once per page load, caches it in memory, and exposes `isBookable(slug)` and the ordered list.
   - **Fail open:** if the request fails or hasn't finished yet, treat every hard-coded home as bookable. That is exactly today's behaviour, and the server still refuses a deleted home at hold time.
2. **Grids and lists** (home page, "all homes", related homes, anything built from the `*Snippet` arrays): hide homes whose `bookable` is `false`. Keep the hard-coded copy, photos and order. A slug the endpoint doesn't know, and a home in the endpoint with no static page, both stay as they are today. Never render a home from endpoint data alone: there is no photo gallery or copy for it.
3. **Static listing pages:** keep the page at the same URL for SEO, because it comes back when the home is re-added. When the home is not bookable:
   - hide or disable the Book button, the date picker and the price calendar;
   - show a clear "not available for booking right now" notice, in both English and Spanish through the existing i18n setup;
   - suggest the bookable homes.
4. **Booking page and search widget:**
   - If a guest arrives with a non-bookable home in the URL, show the same notice instead of a broken flow.
   - Handle `409 property_not_bookable` from hold creation (`POST /api/holds`, `POST /api/deposit-holds`), and `404 property_not_bookable` from `GET /api/calendar/:slug`, with that notice rather than a generic error.
   - Search results already come from the server, so they need no filtering. Check that a home missing from the results renders cleanly.
5. **Do not change anything for guests while every home is bookable,** which is the case today:
   - same pages, URLs, order, copy, images, sitemap and prerender output;
   - existing unit and Playwright tests, visual regression included, pass unchanged.

   This is a hard rule.

## Tests

- **Unit tests** for the catalog service:
  - fail-open on a network error;
  - slug mapping, including the `ES` and spaced-name cases.
- **Component or page tests:**
  - a grid without the deleted home;
  - a listing page in the not-bookable state, in both languages;
  - the booking page handling the two `property_not_bookable` responses.
- **Playwright:** add `/api/properties` to `tests/e2e/helpers/api-mocks.ts`, with all homes bookable by default, so existing specs are unaffected. Add one spec that marks a home not bookable and checks the grid and its listing page.
- Run the full unit and e2e suites and report the results.

## Done means

- A PR in `kalawala-web` with the above, its tests passing, and a description of how to try it locally. To try it, point `REACT_APP_BOOKING_API_BASE_URL` at a local `booking-server` (`npm run dev` in `booking-api`), or mock `/api/properties` with one home set to `bookable: false`.
- Don't merge or deploy. Leave that to the owner.
