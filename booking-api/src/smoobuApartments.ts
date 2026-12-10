/**
 * The apartments that exist in a client's Smoobu account right now
 * (GET /api/apartments: id and name only). Clients take a home off the market
 * by deleting it in Smoobu, and Smoobu sends no webhook for that, so the server
 * reads this list instead (docs/multi-client/listing-lifecycle-plan.md, 2.3).
 *
 * Cached for APARTMENT_LIST_TTL_MS per config (one config per client), so a
 * busy minute costs one Smoobu call per client. A failed fetch returns
 * undefined and is retried after FAILED_FETCH_RETRY_MS; callers then behave as
 * if there were no list (they never take homes off the site on a failure).
 */

import { createSmoobuClient } from "./smoobuClient";
import type { BookingApiConfig, ObservabilityLogger, RouteObservability } from "./types";

export const APARTMENT_LIST_TTL_MS = 60_000;
const FAILED_FETCH_RETRY_MS = 15_000;

export interface SmoobuApartment {
  id: number;
  name: string;
}

export interface SmoobuApartmentList {
  apartments: readonly SmoobuApartment[];
  ids: ReadonlySet<number>;
  /** Changes whenever an apartment is added, removed or renamed. */
  fingerprint: string;
}

interface CachedList {
  list: SmoobuApartmentList | undefined;
  fetchedAtMs: number;
}

const cache = new WeakMap<object, CachedList>();
const inFlight = new WeakMap<object, Promise<SmoobuApartmentList | undefined>>();

export interface ApartmentListOptions {
  logger?: ObservabilityLogger;
  observability?: RouteObservability;
  nowMs?: number;
  /** Fetch even if the cached list is fresh (the scheduled sync). */
  force?: boolean;
}

export async function getSmoobuApartments(
  config: BookingApiConfig,
  options: ApartmentListOptions = {}
): Promise<SmoobuApartmentList | undefined> {
  const nowMs = options.nowMs ?? Date.now();
  const cached = cache.get(config);
  if (cached && !options.force) {
    const ttl = cached.list ? APARTMENT_LIST_TTL_MS : FAILED_FETCH_RETRY_MS;
    if (nowMs - cached.fetchedAtMs < ttl) {
      return cached.list;
    }
  }

  let pending = inFlight.get(config);
  if (!pending) {
    pending = fetchList(config, options)
      .then((list) => {
        cache.set(config, { list, fetchedAtMs: nowMs });
        return list;
      })
      .finally(() => inFlight.delete(config));
    inFlight.set(config, pending);
  }
  return pending;
}

async function fetchList(config: BookingApiConfig, options: ApartmentListOptions): Promise<SmoobuApartmentList | undefined> {
  try {
    const client = await createSmoobuClient(config);
    const response = await client.listApartments<unknown>(options.observability);
    const apartments = parseApartments(response.data);
    if (!apartments) {
      throw new Error("Smoobu returned an apartment list in an unexpected shape.");
    }
    return buildApartmentList(apartments);
  } catch (error) {
    (options.logger ?? options.observability?.logger)?.warn("smoobu_apartment_list_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export function buildApartmentList(apartments: readonly SmoobuApartment[]): SmoobuApartmentList {
  const sorted = [...apartments].sort((a, b) => a.id - b.id);
  return {
    apartments: sorted,
    ids: new Set(sorted.map((apartment) => apartment.id)),
    fingerprint: sorted.map((apartment) => `${apartment.id}:${apartment.name}`).join("|"),
  };
}

function parseApartments(data: unknown): SmoobuApartment[] | undefined {
  const list = data && typeof data === "object" ? (data as { apartments?: unknown }).apartments : undefined;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const apartments: SmoobuApartment[] = [];
  for (const item of list) {
    const id = Number((item as { id?: unknown })?.id);
    const name = (item as { name?: unknown })?.name;
    if (!Number.isInteger(id) || id <= 0) {
      return undefined;
    }
    apartments.push({ id, name: typeof name === "string" ? name : "" });
  }
  return apartments;
}

/** Tests only. */
export function clearSmoobuApartmentCache(config: object): void {
  cache.delete(config);
  inFlight.delete(config);
}
