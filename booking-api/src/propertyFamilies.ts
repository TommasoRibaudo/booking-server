/**
 * Parent/child homes: a complex (Villas Colibri) and its units (Casas Colibri
 * 01-04). docs/multi-client/listing-lifecycle-plan.md, section 4.
 *
 *   booking the complex   takes the complex and every unit
 *   booking a unit        takes the unit and the complex, not its siblings
 *
 * Postgres enforces it for our own holds (migration 0026). This module applies
 * the same rule to what the site shows: a home is offered only if nothing
 * that would block it is taken, and a complex only while every unit is live.
 * Homes outside a family (all of Kalawala's) are unaffected: every helper
 * returns nothing for them.
 */

import type { BookingProperty } from "./propertyCatalog";

export interface PropertyFamilies {
  /** Units of each complex, by the complex's property id. */
  unitsByParent: ReadonlyMap<string, readonly BookingProperty[]>;
  byId: ReadonlyMap<string, BookingProperty>;
}

export function buildFamilies(properties: readonly BookingProperty[]): PropertyFamilies {
  const byId = new Map(properties.map((property) => [property.propertyId, property]));
  const unitsByParent = new Map<string, BookingProperty[]>();
  for (const property of properties) {
    if (property.parentPropertyId && byId.has(property.parentPropertyId)) {
      const units = unitsByParent.get(property.parentPropertyId) ?? [];
      units.push(property);
      unitsByParent.set(property.parentPropertyId, units);
    }
  }
  return { unitsByParent, byId };
}

/** The homes whose occupancy blocks this one: a unit's complex, or a complex's units. */
export function blockingRelatives(families: PropertyFamilies, property: BookingProperty): BookingProperty[] {
  if (property.parentPropertyId) {
    const parent = families.byId.get(property.parentPropertyId);
    return parent ? [parent] : [];
  }
  return [...(families.unitsByParent.get(property.propertyId) ?? [])];
}

export function unitsOf(families: PropertyFamilies, property: BookingProperty): readonly BookingProperty[] {
  return families.unitsByParent.get(property.propertyId) ?? [];
}

export function isInFamily(families: PropertyFamilies, property: BookingProperty): boolean {
  return blockingRelatives(families, property).length > 0;
}

/**
 * Drops each complex that has a unit not in `bookable`: a unit deleted in
 * Smoobu (leased long term, say) can't be part of a whole-complex booking.
 * The other units stay bookable on their own.
 */
export function withCompleteComplexes(
  families: PropertyFamilies,
  bookable: readonly BookingProperty[]
): BookingProperty[] {
  const bookableIds = new Set(bookable.map((property) => property.propertyId));
  return bookable.filter((property) =>
    unitsOf(families, property).every((unit) => bookableIds.has(unit.propertyId))
  );
}
