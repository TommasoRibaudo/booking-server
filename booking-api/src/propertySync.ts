/**
 * Keeps a client's homes in step with its Smoobu account
 * (docs/multi-client/listing-lifecycle-plan.md, 2.3).
 *
 * Clients have one control: they delete a listing in Smoobu to take a home off
 * the market, and add it again to bring it back. Smoobu sends no webhook for
 * either, and a re-added listing gets a new apartment id. So the server
 * compares Smoobu's apartment list (smoobuApartments.ts) with the catalog:
 *
 * - a live home whose apartment is gone      -> `missing`: off search, no new bookings;
 * - a missing home whose apartment is back   -> `live` again (restored);
 * - a new apartment named like exactly one missing home -> re-linked to that
 *   home, keeping its id, slug, page and booking history;
 * - any other new apartment                  -> recorded as unmapped, never published.
 *
 * Circuit breaker: if Smoobu returns no apartments, or none of the live homes,
 * nothing is changed. That is an API or account problem, not a client
 * deleting everything.
 *
 * When it runs: on search and calendar requests whenever the (60 s) apartment
 * list changed since this instance last synced, and on every scheduled
 * watchdog run. Writes are conditional (propertyCatalogStore.ts), so two
 * instances syncing at once apply each change once and alert once.
 *
 * Never throws: a sync problem must not fail a search.
 */

import { withCompleteComplexes } from "./propertyFamilies";
import type { BookingProperty } from "./propertyCatalog";
import {
  CatalogEntry,
  catalogFor,
  PropertyCatalogRepository,
  refreshPropertyCatalog,
} from "./propertyCatalogStore";
import { getSmoobuApartments, SmoobuApartment, SmoobuApartmentList } from "./smoobuApartments";
import type { BookingApiConfig, ObservabilityLogger, RouteObservability } from "./types";

/** Smoobu names are typed by hand: "[NMT]Areka" and "[NMT] Areka" are the same listing. */
export function normalizeSmoobuName(name: string | null | undefined): string {
  return (name ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

export type SyncSkipReason = "empty_list" | "no_live_home_in_list";

export interface CatalogSyncPlan {
  skip?: SyncSkipReason;
  missing: CatalogEntry[];
  restored: CatalogEntry[];
  relinked: { entry: CatalogEntry; apartment: SmoobuApartment }[];
  /** Homes whose apartment is in the list, with the name it has now. */
  seen: { propertyId: string; smoobuApartmentId: number; smoobuName: string }[];
  unmapped: SmoobuApartment[];
}

/** Pure: what has to change so the catalog matches Smoobu's list. */
export function planCatalogSync(entries: readonly CatalogEntry[], list: SmoobuApartmentList): CatalogSyncPlan {
  const plan: CatalogSyncPlan = { missing: [], restored: [], relinked: [], seen: [], unmapped: [] };
  const live = entries.filter((entry) => entry.smoobuLink === "live");

  if (list.apartments.length === 0) {
    return { ...plan, skip: "empty_list" };
  }
  if (live.length > 0 && !live.some((entry) => list.ids.has(entry.property.smoobuApartmentId))) {
    return { ...plan, skip: "no_live_home_in_list" };
  }

  const namesById = new Map(list.apartments.map((apartment) => [apartment.id, apartment.name]));
  const linkedIds = new Set<number>();
  for (const entry of entries) {
    const id = entry.property.smoobuApartmentId;
    const name = namesById.get(id);
    if (name === undefined) {
      if (entry.smoobuLink === "live") {
        plan.missing.push(entry);
      }
      continue;
    }
    linkedIds.add(id);
    if (entry.smoobuLink === "missing") {
      plan.restored.push(entry);
    }
    plan.seen.push({ propertyId: entry.property.propertyId, smoobuApartmentId: id, smoobuName: name });
  }

  // Homes that can take a re-added listing: missing before this pass, or made
  // missing by it (deleted and re-added between two syncs), and not restored.
  const restoredIds = new Set(plan.restored.map((entry) => entry.property.propertyId));
  const candidates = entries.filter(
    (entry) =>
      (entry.smoobuLink === "missing" && !restoredIds.has(entry.property.propertyId)) || plan.missing.includes(entry)
  );

  const unknown = list.apartments.filter((apartment) => !linkedIds.has(apartment.id));
  const unknownByName = countBy(unknown, (apartment) => normalizeSmoobuName(apartment.name));
  for (const apartment of unknown) {
    const key = normalizeSmoobuName(apartment.name);
    const matches = key ? candidates.filter((entry) => normalizeSmoobuName(entry.smoobuName) === key) : [];
    if (matches.length === 1 && unknownByName.get(key) === 1) {
      plan.relinked.push({ entry: matches[0]!, apartment });
    } else {
      plan.unmapped.push(apartment);
    }
  }

  // A home re-linked in this same pass was never really off the market.
  const relinkedIds = new Set(plan.relinked.map((item) => item.entry.property.propertyId));
  plan.missing = plan.missing.filter((entry) => !relinkedIds.has(entry.property.propertyId));
  return plan;
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const k = key(item);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

export interface SyncOptions {
  logger?: ObservabilityLogger;
  observability?: RouteObservability;
  /** Sync even if Smoobu's list hasn't changed since this instance last synced (scheduled runs). */
  force?: boolean;
  nowMs?: number;
}

export type SyncOutcome =
  | { status: "no_database" | "list_unavailable" | "unchanged" | "failed" }
  | { status: "skipped"; reason: SyncSkipReason }
  | { status: "synced"; changed: boolean };

// The list fingerprint each repository (one per client and instance) last
// synced against, so unchanged lists cost no database work.
const lastSyncedFingerprint = new WeakMap<PropertyCatalogRepository, string>();

export async function syncPropertyCatalog(config: BookingApiConfig, options: SyncOptions = {}): Promise<SyncOutcome> {
  const repository = config.propertyCatalog;
  if (!repository) {
    return { status: "no_database" };
  }
  const logger = options.logger ?? options.observability?.logger;
  const nowMs = options.nowMs ?? Date.now();

  try {
    const list = await getSmoobuApartments(config, {
      logger,
      observability: options.observability,
      nowMs,
      force: options.force,
    });
    if (!list) {
      return { status: "list_unavailable" };
    }
    if (!options.force && lastSyncedFingerprint.get(repository) === list.fingerprint) {
      return { status: "unchanged" };
    }

    const entries = await repository.listEntries();
    const plan = planCatalogSync(entries, list);
    lastSyncedFingerprint.set(repository, list.fingerprint);

    if (plan.skip) {
      logger?.error("property_sync_skipped", {
        reason: plan.skip,
        smoobuApartments: list.apartments.length,
        liveHomes: entries.filter((entry) => entry.smoobuLink === "live").length,
        note: "Smoobu's apartment list doesn't look like this client's account; nothing was changed.",
      });
      return { status: "skipped", reason: plan.skip };
    }

    const changed = await applyPlan(config, repository, plan, new Date(nowMs).toISOString(), logger);
    if (changed) {
      await refreshPropertyCatalog(config, logger, nowMs, { force: true });
    }
    return { status: "synced", changed };
  } catch (error) {
    // Forget the fingerprint so the next request tries again.
    lastSyncedFingerprint.delete(repository);
    logger?.warn("property_sync_failed", { error: error instanceof Error ? error.message : String(error) });
    return { status: "failed" };
  }
}

async function applyPlan(
  config: BookingApiConfig,
  repository: PropertyCatalogRepository,
  plan: CatalogSyncPlan,
  nowIso: string,
  logger: ObservabilityLogger | undefined
): Promise<boolean> {
  let changed = false;

  for (const entry of plan.missing) {
    if (await repository.markMissing(entry.property.propertyId, entry.property.smoobuApartmentId, nowIso)) {
      changed = true;
      await reportRemoved(config, entry, nowIso, logger);
    }
  }

  for (const entry of plan.restored) {
    if (await repository.restore(entry.property.propertyId, entry.property.smoobuApartmentId, nowIso)) {
      changed = true;
      logger?.warn("property_sync_listing_restored", describe(entry.property));
    }
  }

  for (const { entry, apartment } of plan.relinked) {
    // A home deleted and re-added between two syncs is still live in the table:
    // mark it missing first so the conditional re-link applies.
    if (entry.smoobuLink === "live") {
      await repository.markMissing(entry.property.propertyId, entry.property.smoobuApartmentId, nowIso);
    }
    if (await repository.relink(entry.property.propertyId, apartment.id, apartment.name, nowIso)) {
      changed = true;
      logger?.warn("property_sync_listing_relinked", {
        ...describe(entry.property),
        previousSmoobuApartmentId: entry.property.smoobuApartmentId,
        smoobuApartmentId: apartment.id,
        smoobuName: apartment.name,
        note: "Re-added in Smoobu under the same name. If it belongs to a group in Smoobu, redo the group link there.",
      });
    }
  }

  await repository.markSeen(plan.seen, nowIso);

  const firstSeen = new Set(await repository.recordUnmapped(plan.unmapped, nowIso));
  for (const apartment of plan.unmapped.filter((item) => firstSeen.has(item.id))) {
    logger?.warn("property_sync_unmapped_apartment", {
      smoobuApartmentId: apartment.id,
      smoobuName: apartment.name,
      note: "A Smoobu listing that matches no home on the website. It stays offline until it is onboarded or linked.",
    });
  }
  await repository.forgetUnmappedExcept(plan.unmapped.map((apartment) => apartment.id));

  return changed;
}

async function reportRemoved(
  config: BookingApiConfig,
  entry: CatalogEntry,
  nowIso: string,
  logger: ObservabilityLogger | undefined
): Promise<void> {
  let stays: { bookingSessionId: string; arrivalDate: string; departureDate: string; smoobuReservationId?: number }[] = [];
  let staysKnown = false;
  try {
    if (config.holds) {
      const all = await config.holds.listConfirmedFutureStays(nowIso.slice(0, 10));
      stays = all.filter((hold) => hold.propertyId === entry.property.propertyId);
      staysKnown = true;
    }
  } catch (error) {
    logger?.warn("property_sync_stay_lookup_failed", { error: error instanceof Error ? error.message : String(error) });
  }

  const fields = {
    ...describe(entry.property),
    smoobuName: entry.smoobuName,
    // "unknown" when the bookings couldn't be read: check them by hand.
    upcomingWebsiteStays: staysKnown ? stays.length : "unknown",
  };
  logger?.warn("property_sync_listing_removed", fields);
  if (stays.length > 0) {
    logger?.error("property_sync_removed_with_bookings", {
      ...fields,
      stays: stays.map((stay) => ({
        bookingSessionId: stay.bookingSessionId,
        arrivalDate: stay.arrivalDate,
        departureDate: stay.departureDate,
        smoobuReservationId: stay.smoobuReservationId,
      })),
      note: "Deleting a listing in Smoobu removes its future bookings there. These website guests are still booked: re-enter or move them.",
    });
  }
}

function describe(property: BookingProperty) {
  return {
    propertyId: property.propertyId,
    slug: property.slug,
    name: property.name,
    smoobuApartmentId: property.smoobuApartmentId,
  };
}

/**
 * The homes that can be searched and booked right now, for this config's client.
 *
 * With a database: syncs first if Smoobu's list changed, then returns the live
 * homes whose apartment is in Smoobu's current list. The list check is what
 * keeps a just-deleted listing out of the Smoobu availability call, which
 * would otherwise fail the whole search. If the list can't be fetched, the
 * live homes are returned as they are.
 *
 * Without a database (tests, local runs): the catalog's bookable homes, with
 * no Smoobu call.
 */
export async function currentlyBookableProperties(
  config: BookingApiConfig,
  observability?: RouteObservability
): Promise<readonly BookingProperty[]> {
  if (!config.propertyCatalog) {
    return catalogFor(config).bookable;
  }
  await syncPropertyCatalog(config, { observability });
  const list = await getSmoobuApartments(config, { observability });
  const catalog = catalogFor(config);
  if (!list) {
    return catalog.bookable;
  }
  // A complex whose unit Smoobu no longer lists drops out with it.
  return withCompleteComplexes(
    catalog.families,
    catalog.bookable.filter((property) => list.ids.has(property.smoobuApartmentId))
  );
}
