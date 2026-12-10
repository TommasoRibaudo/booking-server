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
 *   client's built-in list, `ClientConfig.properties`.
 *
 * Step 1 of the plan: the table holds exactly the built-in list for Kalawala
 * (migration 0024, checked by clientIsolation.pg.test.ts), so nothing
 * changes. Step 2 starts marking homes deleted in Smoobu as `missing`.
 */

import { clientFor } from "./clients";
import type { ClientConfig } from "./clients/types";
import type { BookingProperty, PublicAmenity } from "./propertyCatalog";
import type { BookingApiConfig, ObservabilityLogger } from "./types";

export interface PropertyCatalog {
  /** In display order. */
  properties: readonly BookingProperty[];
  propertiesById: ReadonlyMap<string, BookingProperty>;
  propertiesBySmoobuId: ReadonlyMap<number, BookingProperty>;
}

export interface PropertyCatalogRepository {
  /** The client's homes, in display order. */
  listProperties(): Promise<BookingProperty[]>;
}

/** How long a loaded catalog is used before the next request reloads it. */
export const CATALOG_TTL_MS = 60_000;

interface Queryable {
  query<Row extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

interface PropertyRow {
  id: string;
  smoobu_apartment_id: number;
  canonical_slug: string;
  display_name_en: string;
  guest_capacity: number;
  thumbnail_url: string | null;
  amenities: unknown;
}

export class RdsPropertyCatalogRepository implements PropertyCatalogRepository {
  constructor(
    private readonly pool: Queryable,
    private readonly clientId: string
  ) {}

  async listProperties(): Promise<BookingProperty[]> {
    const result = await this.pool.query<PropertyRow>(
      `
        select id, smoobu_apartment_id, canonical_slug, display_name_en,
               guest_capacity, thumbnail_url, amenities
        from properties
        where client_id = $1
        order by display_order, canonical_slug
      `,
      [this.clientId]
    );
    return result.rows.map(propertyFromRow);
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

export function buildCatalog(properties: readonly BookingProperty[]): PropertyCatalog {
  return {
    properties,
    propertiesById: new Map(properties.map((property) => [property.propertyId, property])),
    propertiesBySmoobuId: new Map(properties.map((property) => [property.smoobuApartmentId, property])),
  };
}

// The built-in list of each client, as a catalog. Keyed by the list itself so
// a test client with its own list gets its own catalog.
const builtInCatalogs = new WeakMap<readonly BookingProperty[], PropertyCatalog>();

function builtInCatalog(client: ClientConfig): PropertyCatalog {
  let catalog = builtInCatalogs.get(client.properties);
  if (!catalog) {
    catalog = buildCatalog(client.properties);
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

/**
 * Reloads the client's catalog from the database when it is older than
 * CATALOG_TTL_MS. Never throws: on failure the previous catalog stays in use.
 * Concurrent callers share one load.
 */
export async function refreshPropertyCatalog(
  config: Pick<BookingApiConfig, "client" | "propertyCatalog">,
  logger?: ObservabilityLogger,
  nowMs: number = Date.now()
): Promise<void> {
  const repository = config.propertyCatalog;
  if (!repository) {
    return;
  }

  const loaded = loadedCatalogs.get(repository);
  if (loaded && nowMs - loaded.loadedAtMs < CATALOG_TTL_MS) {
    return;
  }

  let inFlight = inFlightLoads.get(repository);
  if (!inFlight) {
    inFlight = loadCatalog(repository, clientFor(config), logger, nowMs).finally(() => {
      inFlightLoads.delete(repository);
    });
    inFlightLoads.set(repository, inFlight);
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
    const properties = await repository.listProperties();
    if (properties.length === 0) {
      // An empty catalog would take every home off the site. That is never a
      // deliberate state, so treat it as a failed read.
      throw new Error("The properties table has no rows for this client.");
    }
    loadedCatalogs.set(repository, { catalog: buildCatalog(properties), loadedAtMs: nowMs });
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
