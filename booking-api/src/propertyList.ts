/**
 * GET /api/properties (and /api/c/:client/properties) — the client's homes for
 * its website (docs/multi-client/listing-lifecycle-plan.md, 2.6).
 *
 * Every home that has a page is listed, deleted-in-Smoobu ones included, so a
 * site keeps the page and shows "not available right now" instead of a 404;
 * `bookable` says whether it can be searched and booked at this moment. It
 * follows Smoobu the same way search does (propertySync.ts): a listing deleted
 * in Smoobu turns false within about a minute, a re-added one turns true.
 *
 * Websites read it at runtime (bookable) and at build time (which pages exist).
 * It carries no guest data, so browsers and CDNs may cache it for a minute.
 */

import { jsonResponse } from "./http/response";
import { unitsOf } from "./propertyFamilies";
import { isPetFriendly } from "./propertyCatalog";
import { catalogFor } from "./propertyCatalogStore";
import { currentlyBookableProperties } from "./propertySync";
import type { ApiResponse, BookingApiConfig, HeadersMap, RouteObservability } from "./types";

export const PROPERTY_LIST_MAX_AGE_SECONDS = 60;

export interface PublicPropertySummary {
  propertyId: string;
  slug: string;
  name: string;
  guestCapacity: number;
  thumbnailUrl: string;
  amenities: { code: string; label: string }[];
  petFriendly: boolean;
  bookable: boolean;
  /** A unit's complex (Casa Colibri 01 → Villas Colibri); null for other homes. */
  parentSlug: string | null;
  /** A complex's units, in display order; [] for other homes. */
  unitSlugs: string[];
}

export async function handlePropertyListRequest(
  config: BookingApiConfig,
  responseHeaders: HeadersMap,
  observability?: RouteObservability
): Promise<ApiResponse> {
  const bookable = new Set((await currentlyBookableProperties(config, observability)).map((property) => property.propertyId));
  // Read after the call above, which may just have synced the catalog.
  const catalog = catalogFor(config);
  const properties: PublicPropertySummary[] = catalog.properties.map((property) => ({
    propertyId: property.propertyId,
    slug: property.slug,
    name: property.name,
    guestCapacity: property.guestCapacity,
    thumbnailUrl: property.thumbnailUrl,
    amenities: property.amenities.map(({ code, label }) => ({ code, label })),
    petFriendly: isPetFriendly(property),
    bookable: bookable.has(property.propertyId),
    parentSlug: property.parentPropertyId ? catalog.propertiesById.get(property.parentPropertyId)?.slug ?? null : null,
    unitSlugs: unitsOf(catalog.families, property).map((unit) => unit.slug),
  }));

  return jsonResponse(
    200,
    { properties },
    { ...responseHeaders, "Cache-Control": `public, max-age=${PROPERTY_LIST_MAX_AGE_SECONDS}` }
  );
}
