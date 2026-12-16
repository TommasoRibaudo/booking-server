import { processDepositReminders } from "./depositReminder";
import { clientFor } from "./clients";
import { loadConfig } from "./config";
import { RdsBookingSessionRepository } from "./bookingSessions";
import { getPool } from "./db";
import { RdsPropertyCatalogRepository, refreshPropertyCatalog } from "./propertyCatalogStore";
import { RdsHoldRepository } from "./holds";
import { createObservability } from "./observability";
import { createSmoobuClient } from "./smoobuClient";
import { processExpiredHolds, HoldExpiryResult } from "./holdExpiry";
import { runForEachClient } from "./clientJobs";
import { BookingApiConfig, BookingSecretProvider, ObservabilityLogger } from "./types";

/**
 * Lambda entry point for the scheduled hold expiry worker.
 * Triggered by EventBridge rule (e.g. rate(1 minute)).
 *
 * IMPORTANT — Repository wiring:
 * Default Lambda config gets RDS repositories from the Secrets Manager/RDS
 * pool path before the sweep runs.
 *
 * The core logic in processExpiredHolds is fully tested with in-memory
 * repositories and is reused unchanged by the RDS-backed worker.
 */
export async function handler(): Promise<HoldExpiryResult> {
  const base = loadConfig();
  const observability = createObservability(base.observability);

  return runForEachClient({
    base,
    logger: observability.createLogger({ worker: "hold-expiry" }),
    worker: "hold_expiry",
    run: (config, clientId) =>
      runHoldExpiry(
        config,
        observability.createLogger({ worker: "hold-expiry", ...(clientId ? { client: clientId } : {}) }),
        base.secrets
      ),
  });
}

async function runHoldExpiry(
  config: BookingApiConfig,
  logger: ObservabilityLogger,
  poolSecrets: BookingSecretProvider
): Promise<HoldExpiryResult> {
  await ensureRepositories(config, poolSecrets);

  if (!config.bookingSessions || !config.holds) {
    logger.warn("hold_expiry_no_repositories", {
      hasBookingSessions: !!config.bookingSessions,
      hasHolds: !!config.holds,
      note: "RDS-backed repositories could not be initialised. Worker is a no-op.",
    });
    return {
      processed: 0,
      expired: 0,
      smoobuCancelled: 0,
      smoobuCancelFailed: 0,
      sessionUpdateFailed: 0,
      errors: [],
    };
  }

  await refreshPropertyCatalog(config, logger);
  const smoobuClient = await createSmoobuClient(config);

  const result = await processExpiredHolds({
    client: clientFor(config),
    propertyCatalog: config.propertyCatalog,
    holds: config.holds,
    bookingSessions: config.bookingSessions,
    smoobuClient,
    logger,
    emailConfig: config.email,
  });

  // After the sweep, so a hold that just expired is never reminded. Never
  // allowed to fail the expiry run.
  try {
    const { portalSessionSecret } = await config.secrets.getSecrets();
    const reminders = await processDepositReminders({
      client: clientFor(config),
      propertyCatalog: config.propertyCatalog,
      holds: config.holds,
      bookingSessions: config.bookingSessions,
      logger,
      emailConfig: config.email,
      portalSessionSecret,
      bookingPageBaseUrl: config.bookingPageBaseUrl,
    });
    if (reminders.candidates > 0) {
      logger.info("deposit_reminder_sweep_completed", { ...reminders });
    }
  } catch (error) {
    logger.error("deposit_reminder_sweep_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return result;
}

async function ensureRepositories(config: BookingApiConfig, poolSecrets: BookingSecretProvider): Promise<void> {
  if (config.bookingSessions && config.holds) {
    return;
  }

  // The shared pool always opens with the server's secrets.
  const pool = await getPool({ secretProvider: poolSecrets });
  if (!config.bookingSessions) {
    config.bookingSessions = new RdsBookingSessionRepository(pool, clientFor(config).id);
  }
  if (!config.holds) {
    config.holds = new RdsHoldRepository(pool, clientFor(config).id);
  }
  if (!config.propertyCatalog) {
    config.propertyCatalog = new RdsPropertyCatalogRepository(pool, clientFor(config).id);
  }
}
