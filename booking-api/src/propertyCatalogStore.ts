/**
 * The property catalog a request or job uses: which homes a client has, read
 * from the `properties` table (docs/multi-client/listing-lifecycle-plan.md).
 *
 * Callers use `catalogFor(config)`, which is synchronous. Entry points (the
 * HTTP handler and each scheduled job) call `refreshPropertyCatalog(config)`
 * first; it reloads the client's rows when they are older than CATALOG_TTL_MS.
 *
 * Where the catalog comes from:
 * - A config with a `propertyCatalog` repository (set wherever the server opens
 *   the database) reads the table. A failed read keeps the last catalog loaded
 *   for that client, or the client's built-in list if none was ever loaded, and
 *   logs `property_catalog_load_failed`. A database blip never takes homes off
 *   the site.
 * - A config without one (tests, local runs without a database) uses the
 *   client's built-in list, `ClientConfig.properties`, every home live.
 *
 * Each home is `live` while its Smoobu apartment exists, `missing` once the
 * client deleted it in Smoobu. Only live homes are bookable; missing ones stay
 * in the catalog so existing bookings, the portal and emails keep working.
 * The Smoobu sync (propertySync.ts) is the only writer of the link state.
 */

import { buildFamilies, PropertyFamilies, withCompleteComplexes } from "./propertyFamilies";
import { clientFor } from "./clients";
import type { ClientConfig } from "./clients/types";
import type { BookingProperty, PublicAmenity } from "./propertyCatalog";
import type { BookingApiConfig, ObservabilityLogger } from "./types";

export type SmoobuLink = "live" | "missing";

export interface CatalogEntry {
  property: BookingProperty;
  smoobuLink: SmoobuLink;
  /** The apartment's name in Smoobu when last linked; used to re-link a re-added listing. */
  smoobuName: string | null;
}

export interface PropertyCatalog {
  /** Every home, live or missing, in display order. */
  properties: readonly BookingProperty[];
  /** The live homes, in display order: the ones that can be searched and booked. */
  bookable: readonly BookingProperty[];
  propertiesById: ReadonlyMap<string, BookingProperty>;
  propertiesBySmoobuId: ReadonlyMap<number, BookingProperty>;
  entries: readonly CatalogEntry[];
  /** Complexes and their units (propertyFamilies.ts); empty for most clients. */
  families: PropertyFamilies;
  isBookable(propertyId: string): boolean;
}

export interface UnmappedApartment {
  id: number;
  name: string;
}

export interface PropertyCatalogRepository {
  /** The client's homes with their Smoobu link, in display order. */
  listEntries(): Promise<CatalogEntry[]>;
  /** Read straight from the database, never cached: used before taking a booking. */
  getSmoobuLink(propertyId: string): Promise<SmoobuLink | undefined>;

  // Writes, used only by the Smoobu sync. Each is conditional on the state the
  // sync planned from, so two instances syncing at once can't both apply a
  // change: the one whose update matched a row returns true and reports it.
  markMissing(propertyId: string, smoobuApartmentId: number, nowIso: string): Promise<boolean>;
  restore(propertyId: string, smoobuApartmentId: number, nowIso: string): Promise<boolean>;
  relink(propertyId: string, newApartmentId: number, smoobuName: string, nowIso: string): Promise<boolean>;
  markSeen(seen: readonly { propertyId: string; smoobuApartmentId: number; smoobuName: string }[], nowIso: string): Promise<void>;
  /** Records the apartments; returns the ids seen for the first time. */
  recordUnmapped(apartments: readonly UnmappedApartment[], nowIso: string): Promise<number[]>;
  /** Forgets every recorded apartment except these (linked since, or gone from Smoobu). */
  forgetUnmappedExcept(apartmentIds: readonly number[]): Promise<void>;
}

/** How long a loaded catalog is used before the next request reloads it. */
export const CATALOG_TTL_MS = 60_000;

interface Queryable {
  query<Row extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Row[]; rowCount?: number | null }>;
}

interface PropertyRow {
  id: string;
  smoobu_apartment_id: number;
  canonical_slug: string;
  display_name_en: string;
  guest_capacity: number;
  thumbnail_url: string | null;
  amenities: unknown;
  smoobu_link: SmoobuLink;
  smoobu_name: string | null;
  parent_property_id: string | null;
}

export class RdsPropertyCatalogRepository implements PropertyCatalogRepository {
  constructor(
    private readonly pool: Queryable,
    private readonly clientId: string
  ) {}

  async listEntries(): Promise<CatalogEntry[]> {
    const result = await this.pool.query<PropertyRow>(
      `
        select id, smoobu_apartment_id, canonical_slug, display_name_en,
               guest_capacity, thumbnail_url, amenities, smoobu_link, smoobu_name, parent_property_id
        from properties
        where client_id = $1
        order by display_order, canonical_slug
      `,
      [this.clientId]
    );
    return result.rows.map((row) => ({
      property: propertyFromRow(row),
      smoobuLink: row.smoobu_link,
      smoobuName: row.smoobu_name,
    }));
  }

  async getSmoobuLink(propertyId: string): Promise<SmoobuLink | undefined> {
    const result = await this.pool.query<{ smoobu_link: SmoobuLink }>(
      `select smoobu_link from properties where client_id = $1 and id = $2`,
      [this.clientId, propertyId]
    );
    return result.rows[0]?.smoobu_link;
  }

  async markMissing(propertyId: string, smoobuApartmentId: number, nowIso: string): Promise<boolean> {
    const result = await this.pool.query(
      `
        update properties
        set smoobu_link = 'missing', missing_since = $4, updated_at = now()
        where client_id = $1 and id = $2 and smoobu_apartment_id = $3 and smoobu_link = 'live'
      `,
      [this.clientId, propertyId, smoobuApartmentId, nowIso]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async restore(propertyId: string, smoobuApartmentId: number, nowIso: string): Promise<boolean> {
    const result = await this.pool.query(
      `
        update properties
        set smoobu_link = 'live', missing_since = null, last_seen_at = $4, updated_at = now()
        where client_id = $1 and id = $2 and smoobu_apartment_id = $3 and smoobu_link = 'missing'
      `,
      [this.clientId, propertyId, smoobuApartmentId, nowIso]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async relink(propertyId: string, newApartmentId: number, smoobuName: string, nowIso: string): Promise<boolean> {
    const result = await this.pool.query(
      `
        update properties
        set smoobu_apartment_id = $3, smoobu_name = $4, smoobu_link = 'live',
            missing_since = null, last_seen_at = $5, updated_at = now()
        where client_id = $1 and id = $2 and smoobu_link = 'missing'
      `,
      [this.clientId, propertyId, newApartmentId, smoobuName, nowIso]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markSeen(
    seen: readonly { propertyId: string; smoobuApartmentId: number; smoobuName: string }[],
    nowIso: string
  ): Promise<void> {
    if (seen.length === 0) {
      return;
    }
    await this.pool.query(
      `
        update properties as p
        set last_seen_at = $2, smoobu_name = s.smoobu_name
        from unnest($3::uuid[], $4::integer[], $5::text[]) as s (id, smoobu_apartment_id, smoobu_name)
        where p.client_id = $1 and p.id = s.id and p.smoobu_apartment_id = s.smoobu_apartment_id
      `,
      [
        this.clientId,
        nowIso,
        seen.map((item) => item.propertyId),
        seen.map((item) => item.smoobuApartmentId),
        seen.map((item) => item.smoobuName),
      ]
    );
  }

  async recordUnmapped(apartments: readonly UnmappedApartment[], nowIso: string): Promise<number[]> {
    if (apartments.length === 0) {
      return [];
    }
    // xmax = 0 only on a freshly inserted row, so the first sighting is told
    // apart from the repeats without a second query.
    const result = await this.pool.query<{ smoobu_apartment_id: number; inserted: boolean }>(
      `
        insert into smoobu_unmapped_apartments (client_id, smoobu_apartment_id, smoobu_name, first_seen_at, last_seen_at)
        select $1, a.id, a.name, $2, $2
        from unnest($3::integer[], $4::text[]) as a (id, name)
        on conflict (client_id, smoobu_apartment_id)
          do update set smoobu_name = excluded.smoobu_name, last_seen_at = excluded.last_seen_at
        returning smoobu_apartment_id, (xmax = 0) as inserted
      `,
      [this.clientId, nowIso, apartments.map((item) => item.id), apartments.map((item) => item.name)]
    );
    return result.rows.filter((row) => row.inserted).map((row) => Number(row.smoobu_apartment_id));
  }

  async forgetUnmappedExcept(apartmentIds: readonly number[]): Promise<void> {
    await this.pool.query(
      `delete from smoobu_unmapped_apartments where client_id = $1 and not (smoobu_apartment_id = any($2::integer[]))`,
      [this.clientId, [...apartmentIds]]
    );
  }
}

function propertyFromRow(row: PropertyRow): BookingProperty {
  return {
    propertyId: row.id,
    smoobuApartmentId: Number(row.smoobu_apartment_id),
    slug: row.canonical_slug,
    name: row.display_name_en,
    guestCapacity: Number(row.guest_capacity),
    thumbnailUrl: row.thumbnail_url ?? "",
    amenities: parseAmenities(row.amenities),
    ...(row.parent_property_id ? { parentPropertyId: row.parent_property_id } : {}),
  };
}

function parseAmenities(value: unknown): PublicAmenity[] {
  const list = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(list)) {
    return [];
  }
  return list
    .filter((item): item is { code: unknown; label: unknown } => !!item && typeof item === "object")
    .map((item) => ({ code: String(item.code), label: String(item.label) }));
}

/**
 * The same contract held in memory: tests, and local runs that want the sync
 * without a database. Starts with every home live under its own name.
 */
export class InMemoryPropertyCatalogRepository implements PropertyCatalogRepository {
  entries: CatalogEntry[];
  unmapped = new Map<number, { name: string; firstSeenAt: string; lastSeenAt: string }>();

  constructor(properties: readonly BookingProperty[], smoobuNames: Readonly<Record<number, string>> = {}) {
    this.entries = properties.map((property) => ({
      property: { ...property },
      smoobuLink: "live",
      smoobuName: smoobuNames[property.smoobuApartmentId] ?? property.name,
    }));
  }

  async listEntries(): Promise<CatalogEntry[]> {
    return this.entries.map((entry) => ({ ...entry, property: { ...entry.property } }));
  }

  async getSmoobuLink(propertyId: string): Promise<SmoobuLink | undefined> {
    return this.find(propertyId)?.smoobuLink;
  }

  async markMissing(propertyId: string, smoobuApartmentId: number): Promise<boolean> {
    const entry = this.find(propertyId);
    if (!entry || entry.property.smoobuApartmentId !== smoobuApartmentId || entry.smoobuLink !== "live") {
      return false;
    }
    entry.smoobuLink = "missing";
    return true;
  }

  async restore(propertyId: string, smoobuApartmentId: number): Promise<boolean> {
    const entry = this.find(propertyId);
    if (!entry || entry.property.smoobuApartmentId !== smoobuApartmentId || entry.smoobuLink !== "missing") {
      return false;
    }
    entry.smoobuLink = "live";
    return true;
  }

  async relink(propertyId: string, newApartmentId: number, smoobuName: string): Promise<boolean> {
    const entry = this.find(propertyId);
    if (!entry || entry.smoobuLink !== "missing") {
      return false;
    }
    entry.property = { ...entry.property, smoobuApartmentId: newApartmentId };
    entry.smoobuName = smoobuName;
    entry.smoobuLink = "live";
    return true;
  }

  async markSeen(seen: readonly { propertyId: string; smoobuApartmentId: number; smoobuName: string }[]): Promise<void> {
    for (const item of seen) {
      const entry = this.find(item.propertyId);
      if (entry && entry.property.smoobuApartmentId === item.smoobuApartmentId) {
        entry.smoobuName = item.smoobuName;
      }
    }
  }

  async recordUnmapped(apartments: readonly UnmappedApartment[], nowIso: string): Promise<number[]> {
    const firstSeen: number[] = [];
    for (const apartment of apartments) {
      const existing = this.unmapped.get(apartment.id);
      if (!existing) {
        firstSeen.push(apartment.id);
      }
      this.unmapped.set(apartment.id, {
        name: apartment.name,
        firstSeenAt: existing?.firstSeenAt ?? nowIso,
        lastSeenAt: nowIso,
      });
    }
    return firstSeen;
  }

  async forgetUnmappedExcept(apartmentIds: readonly number[]): Promise<void> {
    const keep = new Set(apartmentIds);
    for (const id of [...this.unmapped.keys()]) {
      if (!keep.has(id)) {
        this.unmapped.delete(id);
      }
    }
  }

  private find(propertyId: string): CatalogEntry | undefined {
    return this.entries.find((entry) => entry.property.propertyId === propertyId);
  }
}

export function buildCatalog(entries: readonly CatalogEntry[]): PropertyCatalog {
  const properties = entries.map((entry) => entry.property);
  const families = buildFamilies(properties);
  const live = new Set(entries.filter((entry) => entry.smoobuLink === "live").map((entry) => entry.property.propertyId));
  // A complex is bookable only while every unit is live.
  const bookable = withCompleteComplexes(
    families,
    properties.filter((property) => live.has(property.propertyId))
  );
  const bookableIds = new Set(bookable.map((property) => property.propertyId));
  return {
    properties,
    bookable,
    propertiesById: new Map(properties.map((property) => [property.propertyId, property])),
    propertiesBySmoobuId: new Map(properties.map((property) => [property.smoobuApartmentId, property])),
    entries,
    families,
    isBookable: (propertyId) => bookableIds.has(propertyId),
  };
}

// The built-in list of each client, as a catalog. Keyed by the list itself so
// a test client with its own list gets its own catalog.
const builtInCatalogs = new WeakMap<readonly BookingProperty[], PropertyCatalog>();

function builtInCatalog(client: ClientConfig): PropertyCatalog {
  let catalog = builtInCatalogs.get(client.properties);
  if (!catalog) {
    catalog = buildCatalog(
      client.properties.map((property) => ({ property, smoobuLink: "live", smoobuName: null }))
    );
    // Keep the very same array, so callers comparing against the list still can.
    catalog = { ...catalog, properties: client.properties, bookable: client.properties };
    builtInCatalogs.set(client.properties, catalog);
  }
  return catalog;
}

interface LoadedCatalog {
  catalog: PropertyCatalog;
  loadedAtMs: number;
}

// Loaded catalogs, by repository: each client's config has its own repository,
// so this is per client, and a test's repository never sees another's rows.
const loadedCatalogs = new WeakMap<PropertyCatalogRepository, LoadedCatalog>();
const inFlightLoads = new WeakMap<PropertyCatalogRepository, Promise<void>>();

/** The catalog for this config's client. Call refreshPropertyCatalog first at each entry point. */
export function catalogFor(config: Pick<BookingApiConfig, "client" | "propertyCatalog">): PropertyCatalog {
  const repository = config.propertyCatalog;
  const loaded = repository ? loadedCatalogs.get(repository) : undefined;
  return loaded?.catalog ?? builtInCatalog(clientFor(config));
}

export interface RefreshOptions {
  /** Reload even if the catalog is younger than the TTL: after the sync changed it. */
  force?: boolean;
}

/**
 * Reloads the client's catalog from the database when it is older than
 * CATALOG_TTL_MS. Never throws: on failure the previous catalog stays in use.
 * Concurrent callers share one load.
 */
export async function refreshPropertyCatalog(
  config: Pick<BookingApiConfig, "client" | "propertyCatalog">,
  logger?: ObservabilityLogger,
  nowMs: number = Date.now(),
  options: RefreshOptions = {}
): Promise<void> {
  const repository = config.propertyCatalog;
  if (!repository) {
    return;
  }

  const loaded = loadedCatalogs.get(repository);
  if (!options.force && loaded && nowMs - loaded.loadedAtMs < CATALOG_TTL_MS) {
    return;
  }

  let inFlight = inFlightLoads.get(repository);
  if (!inFlight || options.force) {
    const load = (inFlight ?? Promise.resolve())
      .then(() => loadCatalog(repository, clientFor(config), logger, nowMs))
      .finally(() => {
        if (inFlightLoads.get(repository) === load) {
          inFlightLoads.delete(repository);
        }
      });
    inFlightLoads.set(repository, load);
    inFlight = load;
  }
  await inFlight;
}

async function loadCatalog(
  repository: PropertyCatalogRepository,
  client: ClientConfig,
  logger: ObservabilityLogger | undefined,
  nowMs: number
): Promise<void> {
  try {
    const entries = await repository.listEntries();
    if (entries.length === 0) {
      // An empty catalog would take every home off the site. That is never a
      // deliberate state, so treat it as a failed read.
      throw new Error("The properties table has no rows for this client.");
    }
    loadedCatalogs.set(repository, { catalog: buildCatalog(entries), loadedAtMs: nowMs });
  } catch (error) {
    const previous = loadedCatalogs.get(repository);
    logger?.warn("property_catalog_load_failed", {
      client: client.id,
      fallback: previous ? "last_loaded" : "built_in",
      error: error instanceof Error ? error.message : String(error),
    });
    // Retry on the next request rather than hammering a failing database on
    // every one: keep whatever we had, stamped now.
    loadedCatalogs.set(repository, {
      catalog: previous?.catalog ?? builtInCatalog(client),
      loadedAtMs: nowMs,
    });
  }
}
