import { BookingLanguage } from "./bookingSessions";
import { kalawalaProperties } from "./clients/kalawala/properties";

export interface PublicAmenity {
  code: string;
  label: string;
}

export interface BookingProperty {
  propertyId: string;
  smoobuApartmentId: number;
  slug: string;
  name: string;
  guestCapacity: number;
  thumbnailUrl: string;
  amenities: PublicAmenity[];
  /**
   * Set on a unit of a complex (Casa Colibri 01 → Villas Colibri). Booking the
   * complex takes every unit; booking a unit takes the complex, not its
   * siblings (propertyFamilies.ts). Absent for every other home.
   */
  parentPropertyId?: string;
}

/** Kalawala's homes, kept under the old name for existing callers. */
export const BOOKING_PROPERTIES: BookingProperty[] = kalawalaProperties;

/**
 * Whether the home accepts a pet. Derived from the `pet` amenity so the badge a
 * guest sees on the card and the filter behind the "travelling with a pet"
 * toggle can never disagree: Casa Geco, Rana, Tucano, Pappagallo and Lirio.
 */
export function isPetFriendly(property: BookingProperty): boolean {
  return property.amenities.some((amenity) => amenity.code === "pet");
}

export const BOOKING_PROPERTIES_BY_SMOOBU_ID = new Map(
  BOOKING_PROPERTIES.map((property) => [property.smoobuApartmentId, property])
);

export const BOOKING_PROPERTIES_BY_ID = new Map(BOOKING_PROPERTIES.map((property) => [property.propertyId, property]));

/**
 * Mirrors the frontend's `pathForKey` rule (src/routes.config.ts): English
 * keeps the bare root, every other locale gets a `/:locale/` prefix on the
 * same slug — listing slugs are not translated per locale (routes.manifest.json
 * only defines `en`/`es` slugs and every other locale falls back to the
 * English one). Booking-api can't import frontend code directly (separate
 * package/deploy), so the rule is duplicated here rather than shared.
 */
export function listingUrlForLanguage(slug: string, language: BookingLanguage): string {
  return language === "en" ? `/${slug}` : `/${language}/${slug}`;
}
