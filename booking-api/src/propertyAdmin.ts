/**
 * propertyAdmin.ts — the staff commands behind `npm run property`
 * (docs/multi-client/listing-lifecycle-plan.md, 2.5).
 *
 * The Smoobu sync (propertySync.ts) handles deletions and same-name re-adds on
 * its own. Two things it can't do, because Smoobu's API has no photos, copy or
 * slug:
 *
 *   onboard  publish a Smoobu listing we have never seen as a new home
 *   link     attach a re-added listing to its old home when the sync couldn't
 *            (renamed on re-add, or two homes with the same name)
 *
 * plus `status`, which lists the client's homes and the Smoobu listings that
 * match none of them. Every command is checked against the client's live
 * Smoobu account first, and `dryRun` reports what would change without
 * writing.
 *
 * The production database is private, so this runs inside the VPC in the
 * property-admin Lambda (propertyAdminHandler.ts); scripts/property.js
 * invokes it. Running API instances pick a change up within a minute (the
 * catalog's 60 s reload).
 */

import { normalizeSmoobuName } from "./propertySync";
import type { SmoobuApartment } from "./smoobuApartments";
import type { PublicAmenity } from "./propertyCatalog";
import { isValidSlugForClient, slugRuleDescription } from "./slugRules";

export interface Queryable {
  query<Row extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Row[]; rowCount?: number | null }>;
}

/** The two Smoobu reads the commands need, so tests can stand in for Smoobu. */
export interface PropertyAdminSmoobu {
  /** The client's apartments, or undefined if Smoobu couldn't be read. */
  listApartments(): Promise<readonly SmoobuApartment[] | undefined>;
  /** GET /api/apartments/{id}: rooms, equipment. Undefined if unavailable. */
  getApartment(apartmentId: number): Promise<unknown>;
}

export type PropertyCommand =
  | { command: "status" }
  | {
      command: "onboard";
      smoobuApartmentId: number;
      slug: string;
      thumbnailUrl: string;
      name?: string;
      nameEs?: string;
      guestCapacity?: number;
      /** "wifi", or "wifi:100Mbps WiFi" for a label of its own. */
      amenities?: readonly string[];
      /** The complex this home is a unit of (Villas Colibri). */
      parentSlug?: string;
      dryRun?: boolean;
    }
  | { command: "link"; slug: string; smoobuApartmentId: number; dryRun?: boolean }
  /** Makes a home a unit of a complex, or (parentSlug null) standalone again. */
  | { command: "set-parent"; slug: string; parentSlug: string | null; dryRun?: boolean };

export class PropertyCommandError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "PropertyCommandError";
  }
}

/** Default labels, as Kalawala's site words them. Any home may override one. */
export const AMENITY_LABELS: Readonly<Record<string, string>> = {
  bath: "Private equipped bathroom",
  kitchen: "Private equipped kitchen",
  ac: "A/C",
  parking: "Private parking",
  wifi: "WiFi",
  pet: "Pet friendly",
  pool: "Private pool",
};

// Smoobu equipment names, matched loosely, that map to an amenity code. Only
// used when the command gives no amenities, and always shown in the result so
// staff can correct it.
const EQUIPMENT_HINTS: readonly [RegExp, string][] = [
  [/wi-?fi|internet/i, "wifi"],
  [/air ?condition|a\/c\b/i, "ac"],
  [/kitchen/i, "kitchen"],
  [/parking/i, "parking"],
  [/pets? allowed|pet friendly/i, "pet"],
  [/pool/i, "pool"],
];


interface HomeRow {
  id: string;
  canonical_slug: string;
  display_name_en: string;
  smoobu_apartment_id: number;
  smoobu_link: "live" | "missing";
  smoobu_name: string | null;
  missing_since: string | null;
  parent_property_id: string | null;
}

export async function runPropertyCommand(
  db: Queryable,
  clientId: string,
  smoobu: PropertyAdminSmoobu,
  input: PropertyCommand,
  now: Date = new Date()
): Promise<Record<string, unknown>> {
  const apartments = await smoobu.listApartments();
  if (!apartments) {
    throw new PropertyCommandError("smoobu_unavailable", "Smoobu's apartment list couldn't be read. Nothing was changed.");
  }

  switch (input.command) {
    case "status":
      return status(db, clientId, apartments);
    case "onboard":
      return onboard(db, clientId, smoobu, apartments, input, now);
    case "link":
      return link(db, clientId, apartments, input, now);
    case "set-parent":
      return setParent(db, clientId, input);
    default:
      throw new PropertyCommandError("unknown_command", `Unknown command '${(input as { command?: string }).command}'.`);
  }
}

async function loadHomes(db: Queryable, clientId: string): Promise<HomeRow[]> {
  const result = await db.query<HomeRow>(
    `
      select id, canonical_slug, display_name_en, smoobu_apartment_id, smoobu_link, smoobu_name, missing_since,
             parent_property_id
      from properties
      where client_id = $1
      order by display_order, canonical_slug
    `,
    [clientId]
  );
  return result.rows.map((row) => ({ ...row, smoobu_apartment_id: Number(row.smoobu_apartment_id) }));
}

async function status(db: Queryable, clientId: string, apartments: readonly SmoobuApartment[]) {
  const homes = await loadHomes(db, clientId);
  const linked = new Set(homes.map((home) => home.smoobu_apartment_id));
  const inSmoobu = new Set(apartments.map((apartment) => apartment.id));
  return {
    client: clientId,
    homes: homes.map((home) => ({
      slug: home.canonical_slug,
      name: home.display_name_en,
      link: home.smoobu_link,
      smoobuApartmentId: home.smoobu_apartment_id,
      smoobuName: home.smoobu_name,
      inSmoobu: inSmoobu.has(home.smoobu_apartment_id),
      ...(home.parent_property_id
        ? { parentSlug: homes.find((parent) => parent.id === home.parent_property_id)?.canonical_slug }
        : {}),
      ...(home.missing_since ? { missingSince: new Date(home.missing_since).toISOString() } : {}),
    })),
    // Listings in Smoobu that no home uses: onboard them or link them.
    unmatchedSmoobuListings: apartments.filter((apartment) => !linked.has(apartment.id)),
  };
}

async function onboard(
  db: Queryable,
  clientId: string,
  smoobu: PropertyAdminSmoobu,
  apartments: readonly SmoobuApartment[],
  input: Extract<PropertyCommand, { command: "onboard" }>,
  now: Date
) {
  const apartment = apartments.find((item) => item.id === input.smoobuApartmentId);
  if (!apartment) {
    throw new PropertyCommandError(
      "apartment_not_in_smoobu",
      `Apartment ${input.smoobuApartmentId} isn't in this client's Smoobu account.`
    );
  }
  if (!isValidSlugForClient(input.slug, clientId)) {
    throw new PropertyCommandError(
      "invalid_slug",
      `Slug '${input.slug}' must be ${slugRuleDescription(clientId)} (it becomes the page URL).`
    );
  }
  if (!input.thumbnailUrl || !/^https:\/\//.test(input.thumbnailUrl)) {
    throw new PropertyCommandError("invalid_thumbnail", "A thumbnail https URL is required.");
  }

  const homes = await loadHomes(db, clientId);
  const owner = homes.find((home) => home.smoobu_apartment_id === apartment.id);
  if (owner) {
    throw new PropertyCommandError("apartment_already_linked", `Apartment ${apartment.id} is already home '${owner.canonical_slug}'.`);
  }
  // A missing home with this name is almost certainly the same home re-added:
  // linking keeps its page, URL and bookings. Onboarding would make a second one.
  const sameName = homes.filter(
    (home) => home.smoobu_link === "missing" && normalizeSmoobuName(home.smoobu_name) === normalizeSmoobuName(apartment.name)
  );
  if (sameName.length > 0) {
    throw new PropertyCommandError(
      "looks_like_a_readd",
      `Apartment ${apartment.id} has the name of missing home(s) ${sameName.map((home) => home.canonical_slug).join(", ")}. ` +
        `Use 'link' to bring that home back instead.`
    );
  }
  const slugTaken = await db.query<{ client_id: string }>(
    `select client_id from properties where lower(canonical_slug) = lower($1) or lower(spanish_slug) = lower($1)`,
    [input.slug]
  );
  if (slugTaken.rows.length > 0) {
    throw new PropertyCommandError("slug_taken", `Slug '${input.slug}' is already used.`);
  }

  let parent: HomeRow | undefined;
  if (input.parentSlug) {
    parent = homes.find((home) => home.canonical_slug.toLowerCase() === input.parentSlug!.toLowerCase());
    if (!parent) {
      throw new PropertyCommandError("unknown_home", `No home '${input.parentSlug}' for this client to be the parent.`);
    }
    if (parent.parent_property_id) {
      throw new PropertyCommandError("parent_is_a_unit", `'${parent.canonical_slug}' is itself a unit; a complex can't be a unit.`);
    }
  }

  const details = asRecord(await smoobu.getApartment(apartment.id));
  const rooms = asRecord(details?.rooms);
  const smoobuCapacity = Number(rooms?.maxOccupancy);
  const guestCapacity = input.guestCapacity ?? (Number.isInteger(smoobuCapacity) && smoobuCapacity > 0 ? smoobuCapacity : undefined);
  if (!guestCapacity || !Number.isInteger(guestCapacity) || guestCapacity <= 0) {
    throw new PropertyCommandError("capacity_unknown", "Smoobu gives no guest capacity for this listing; pass --capacity.");
  }

  const equipment = Array.isArray(details?.equipments) ? details!.equipments.map(String) : [];
  const amenities = input.amenities ? parseAmenities(input.amenities) : amenitiesFromEquipment(equipment);
  const name = input.name?.trim() || defaultDisplayName(apartment.name);

  const home = {
    slug: input.slug,
    name,
    nameEs: input.nameEs?.trim() || name,
    guestCapacity,
    thumbnailUrl: input.thumbnailUrl,
    amenities,
    smoobuApartmentId: apartment.id,
    smoobuName: apartment.name,
    ...(parent ? { parentSlug: parent.canonical_slug } : {}),
  };
  const fromSmoobu = { capacity: Number.isFinite(smoobuCapacity) ? smoobuCapacity : null, equipment };

  if (input.dryRun) {
    return { dryRun: true, wouldOnboard: home, fromSmoobu };
  }

  const nowIso = now.toISOString();
  let inserted: { rows: { id: string }[] };
  try {
    inserted = await db.query<{ id: string }>(
      `
        insert into properties (
          client_id, smoobu_apartment_id, canonical_slug, english_slug, spanish_slug,
          display_name_en, display_name_es, guest_capacity, thumbnail_url, amenities,
          smoobu_link, smoobu_name, last_seen_at, display_order, parent_property_id
        )
        select $1, $2, $3, $3, $3 || 'ES', $4, $5, $6, $7, $8::jsonb, 'live', $9, $10,
               coalesce((select max(display_order) + 1 from properties where client_id = $1), 0), $11
        returning id
      `,
      [
        clientId,
        apartment.id,
        input.slug,
        name,
        home.nameEs,
        guestCapacity,
        input.thumbnailUrl,
        JSON.stringify(amenities),
        apartment.name,
        nowIso,
        parent?.id ?? null,
      ]
    );
  } catch (error) {
    // Two staff onboarding the same listing or slug at once: the unique
    // constraints decide, and the loser is told plainly.
    if ((error as { code?: string }).code === "23505") {
      throw new PropertyCommandError("already_exists", `Apartment ${apartment.id} or slug '${input.slug}' was just taken.`);
    }
    throw error;
  }
  await forgetUnmapped(db, clientId, apartment.id);

  return { onboarded: { propertyId: inserted.rows[0]!.id, ...home }, fromSmoobu };
}

async function link(
  db: Queryable,
  clientId: string,
  apartments: readonly SmoobuApartment[],
  input: Extract<PropertyCommand, { command: "link" }>,
  now: Date
) {
  const apartment = apartments.find((item) => item.id === input.smoobuApartmentId);
  if (!apartment) {
    throw new PropertyCommandError(
      "apartment_not_in_smoobu",
      `Apartment ${input.smoobuApartmentId} isn't in this client's Smoobu account.`
    );
  }

  const homes = await loadHomes(db, clientId);
  const home = homes.find((item) => item.canonical_slug.toLowerCase() === input.slug.toLowerCase());
  if (!home) {
    throw new PropertyCommandError("unknown_home", `No home '${input.slug}' for this client.`);
  }
  if (home.smoobu_apartment_id === apartment.id) {
    throw new PropertyCommandError("already_linked", `Home '${home.canonical_slug}' is already linked to apartment ${apartment.id}.`);
  }
  const owner = homes.find((item) => item.smoobu_apartment_id === apartment.id);
  if (owner) {
    throw new PropertyCommandError("apartment_already_linked", `Apartment ${apartment.id} is already home '${owner.canonical_slug}'.`);
  }
  const currentStillInSmoobu = apartments.some((item) => item.id === home.smoobu_apartment_id);
  if (home.smoobu_link === "live" && currentStillInSmoobu) {
    // Moving a bookable home to another listing would orphan the bookings on
    // its current one. Delete that listing in Smoobu first.
    throw new PropertyCommandError(
      "home_still_live",
      `Home '${home.canonical_slug}' is live on apartment ${home.smoobu_apartment_id}, which is still in Smoobu. ` +
        `Delete that listing in Smoobu first if the home really moved.`
    );
  }

  const change = {
    slug: home.canonical_slug,
    previousSmoobuApartmentId: home.smoobu_apartment_id,
    smoobuApartmentId: apartment.id,
    smoobuName: apartment.name,
  };
  if (input.dryRun) {
    return { dryRun: true, wouldLink: change };
  }

  // Conditional on the row being as read above, so a sync relinking the same
  // home in the meantime isn't overwritten.
  const updated = await db.query(
    `
      update properties
      set smoobu_apartment_id = $3, smoobu_name = $4, smoobu_link = 'live',
          missing_since = null, last_seen_at = $5, updated_at = now()
      where client_id = $1 and id = $2 and smoobu_apartment_id = $6
    `,
    [clientId, home.id, apartment.id, apartment.name, now.toISOString(), home.smoobu_apartment_id]
  ).catch((error: { code?: string }) => {
    if (error.code === "23505") {
      throw new PropertyCommandError("apartment_already_linked", `Apartment ${apartment.id} was just linked to another home.`);
    }
    throw error;
  });
  if ((updated.rowCount ?? 0) === 0) {
    throw new PropertyCommandError("changed_meanwhile", `Home '${home.canonical_slug}' changed while linking; run 'status' and try again.`);
  }
  await forgetUnmapped(db, clientId, apartment.id);

  return {
    linked: change,
    reminder: "If this listing belongs to a group in Smoobu (main/sub-units), set the group up again there.",
  };
}

async function setParent(db: Queryable, clientId: string, input: Extract<PropertyCommand, { command: "set-parent" }>) {
  const homes = await loadHomes(db, clientId);
  const find = (slug: string) => homes.find((home) => home.canonical_slug.toLowerCase() === slug.toLowerCase());
  const home = find(input.slug);
  if (!home) {
    throw new PropertyCommandError("unknown_home", `No home '${input.slug}' for this client.`);
  }
  const parent = input.parentSlug ? find(input.parentSlug) : undefined;
  if (input.parentSlug && !parent) {
    throw new PropertyCommandError("unknown_home", `No home '${input.parentSlug}' for this client to be the parent.`);
  }
  if ((parent?.id ?? null) === home.parent_property_id) {
    throw new PropertyCommandError("unchanged", `'${home.canonical_slug}' already has that parent.`);
  }

  const previousParent = homes.find((candidate) => candidate.id === home.parent_property_id);
  const change = {
    slug: home.canonical_slug,
    parentSlug: parent?.canonical_slug ?? null,
    previousParentSlug: previousParent?.canonical_slug ?? null,
  };
  if (input.dryRun) {
    return { dryRun: true, wouldSetParent: change };
  }

  try {
    // The database moves the claims of existing bookings with it, and refuses
    // if the unit is booked on nights the complex is (migration 0026).
    await db.query(`update properties set parent_property_id = $3, updated_at = now() where client_id = $1 and id = $2`, [
      clientId,
      home.id,
      parent?.id ?? null,
    ]);
  } catch (error) {
    const pgError = error as { code?: string; constraint?: string; message?: string };
    if (pgError.code === "23P01") {
      throw new PropertyCommandError(
        "overlapping_bookings",
        `'${home.canonical_slug}' and '${parent?.canonical_slug}' are both booked on overlapping nights; resolve that first.`
      );
    }
    if (pgError.code === "23514") {
      throw new PropertyCommandError("invalid_parent", pgError.message ?? "That parent isn't allowed.");
    }
    throw error;
  }

  return {
    parentSet: change,
    reminder: "Set the same group up in Smoobu (Group accommodations: the complex as main unit, the units as sub-units).",
  };
}

async function forgetUnmapped(db: Queryable, clientId: string, apartmentId: number): Promise<void> {
  await db.query(`delete from smoobu_unmapped_apartments where client_id = $1 and smoobu_apartment_id = $2`, [clientId, apartmentId]);
}

export function parseAmenities(items: readonly string[]): PublicAmenity[] {
  const seen = new Set<string>();
  const amenities: PublicAmenity[] = [];
  for (const raw of items) {
    const [codePart, ...labelParts] = raw.split(":");
    const code = codePart!.trim().toLowerCase();
    if (!code) continue;
    const label = labelParts.join(":").trim() || AMENITY_LABELS[code];
    if (!label) {
      throw new PropertyCommandError(
        "unknown_amenity",
        `Unknown amenity '${code}'. Known: ${Object.keys(AMENITY_LABELS).join(", ")}; or give a label as code:label.`
      );
    }
    if (seen.has(code)) continue;
    seen.add(code);
    amenities.push({ code, label });
  }
  return amenities;
}

function amenitiesFromEquipment(equipment: readonly string[]): PublicAmenity[] {
  const codes = Object.keys(AMENITY_LABELS).filter((code) =>
    equipment.some((item) => EQUIPMENT_HINTS.some(([pattern, hint]) => hint === code && pattern.test(item)))
  );
  return codes.map((code) => ({ code, label: AMENITY_LABELS[code]! }));
}

/** "[NMT]Areka" → "Areka": the bracketed prefix is Smoobu bookkeeping, not a name guests see. */
export function defaultDisplayName(smoobuName: string): string {
  return smoobuName.replace(/^\s*\[[^\]]*\]\s*/, "").trim() || smoobuName.trim();
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" ? (value as Record<string, any>) : undefined;
}
