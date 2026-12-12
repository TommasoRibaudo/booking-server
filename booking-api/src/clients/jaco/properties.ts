import type { BookingProperty } from "../../propertyCatalog";

/**
 * Jaco Vacation's homes, as its website names them (jaco-vacation-web matches
 * photos, links and the lease sync by slug, so these slugs are fixed).
 *
 * The server reads Jaco's homes from the `properties` table. Rows are created
 * with `npm run property -- onboard jaco <smoobuApartmentId> --slug <slug> ...`
 * once Jaco's Smoobu apartment ids are known: the complex first, then its units
 * with `--parent villas-colibri-00`. Until then the built-in list is empty, so
 * a failed first database read shows no homes rather than invented ones.
 */
export const jacoProperties: BookingProperty[] = [];

export function jacoThumbnailUrl(slug: string): string {
  return `https://www.jacovacation.com/thumbs/${slug}.jpg`;
}

export interface JacoHomePlan {
  slug: string;
  kind: "house" | "villa" | "condo" | "penthouse";
  guestCapacity: number;
  /** Carries the `pet` amenity. Jaco allows pets in houses and villas only. */
  pets: boolean;
  /** The complex this home is a unit of. */
  parentSlug?: string;
}

/**
 * What to onboard, from the website's handoff (2026-12-12): 13 homes. Condo 201
 * and Condo Maras 8-13 were dropped for good the same day.
 *
 * Thumbnails: https://www.jacovacation.com/thumbs/<slug>.jpg. They resolve only
 * once the domain moves to the new host, which is before launch; the server
 * never fetches them, and the site shows its own photos by slug.
 */
export const jacoHomePlan: readonly JacoHomePlan[] = [
  { slug: "casa-34", kind: "house", guestCapacity: 8, pets: true },
  { slug: "casa-jenga", kind: "house", guestCapacity: 14, pets: true },
  { slug: "casa-oasis-45", kind: "house", guestCapacity: 7, pets: true },
  { slug: "casa-rexa-42", kind: "house", guestCapacity: 8, pets: true },
  { slug: "villas-terry-64", kind: "villa", guestCapacity: 14, pets: true },
  { slug: "villas-colibri-00", kind: "villa", guestCapacity: 20, pets: true },
  { slug: "casa-colibri-01", kind: "house", guestCapacity: 4, pets: true, parentSlug: "villas-colibri-00" },
  { slug: "casa-colibri-02", kind: "house", guestCapacity: 4, pets: true, parentSlug: "villas-colibri-00" },
  { slug: "casa-colibri-03", kind: "house", guestCapacity: 6, pets: true, parentSlug: "villas-colibri-00" },
  { slug: "casa-colibri-04", kind: "house", guestCapacity: 6, pets: true, parentSlug: "villas-colibri-00" },
  { slug: "condo-104", kind: "condo", guestCapacity: 4, pets: false },
  { slug: "condo-munoz-3-12", kind: "condo", guestCapacity: 6, pets: false },
  { slug: "penthouse-cristal-702n", kind: "penthouse", guestCapacity: 8, pets: false },
];
