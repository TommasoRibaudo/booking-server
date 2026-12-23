import { clientFor, paymentProvidersFor } from "./clients";
import { loadConfig } from "./config";
import { RdsBookingSessionRepository } from "./bookingSessions";
import { getPool } from "./db";
import { createObservability } from "./observability";
import { RdsPaymentRepository } from "./payments";
import { createPayPalClient } from "./paypalClient";
import { RdsHoldRepository } from "./holds";
import { reconcileTilopayPayments } from "./tilopayPayments";
import { reconcilePendingPayments, ReconciliationResult } from "./paymentReconciliation";
import { runForEachClient } from "./clientJobs";
import { BookingApiConfig, BookingSecretProvider, ObservabilityLogger } from "./types";

/**
 * Lambda entry point for the scheduled payment reconciliation worker.
 * Triggered by EventBridge rule (e.g. rate(5 minutes)).
 *
 * Checks all "pending PayPal" sessions against the PayPal Orders API
 * and resolves missing webhooks or stale/abandoned payments.
 *
 * IMPORTANT — Repository wiring:
 * Default Lambda config gets RDS repositories from the Secrets Manager/RDS
 * pool path before reconciliation runs.
 *
 * The core logic in reconcilePendingPayments is fully tested with in-memory
 * repositories and is reused unchanged by the RDS-backed worker.
 */
export async function handler(): Promise<ReconciliationResult> {
  const base = loadConfig();
  const observability = createObservability(base.observability);

  return runForEachClient({
    base,
    logger: observability.createLogger({ worker: "payment-reconciliation" }),
    worker: "payment_reconciliation",
    run: (config, clientId) =>
      runReconciliation(
        config,
        observability.createLogger({ worker: "payment-reconciliation", ...(clientId ? { client: clientId } : {}) }),
        base.secrets
      ),
  });
}

export async function runReconciliation(
  config: BookingApiConfig,
  logger: ObservabilityLogger,
  poolSecrets: BookingSecretProvider
): Promise<ReconciliationResult> {
  // A client can take cards through more than one provider (Kalawala: PayPal
  // and Tilopay). Each provider's payments are reconciled on their own, and a
  // failure of one never stops the other.
  const providers = paymentProvidersFor(clientFor(config));
  let total = emptyResult();

  if (providers.includes("paypal")) {
    total = addResults(total, await reconcilePayPal(config, logger, poolSecrets));
  }

  if (providers.includes("tilopay")) {
    if (providers.length === 1) {
      total = addResults(total, await reconcileTilopay(config, logger, poolSecrets));
    } else {
      try {
        total = addResults(total, await reconcileTilopay(config, logger, poolSecrets));
      } catch (error) {
        logger.error("tilopay_reconciliation_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        total = { ...total, providerErrors: total.providerErrors + 1 };
      }
    }
  }

  if (!providers.includes("paypal") && !providers.includes("tilopay")) {
    logger.info("payment_reconciliation_skipped", { reason: "client_not_on_paypal" });
  }

  return total;
}

/** A Tilopay client's own lookup, against Tilopay (tilopayPayments.ts). */
async function reconcileTilopay(
  config: BookingApiConfig,
  logger: ObservabilityLogger,
  poolSecrets: BookingSecretProvider
): Promise<ReconciliationResult> {
  await ensureRepositories(config, poolSecrets, { holds: true });
  if (!config.bookingSessions || !config.payments || !config.holds) {
    logger.warn("payment_reconciliation_no_repositories", { provider: "tilopay" });
    return emptyResult();
  }
  const tilopay = await reconcileTilopayPayments(config, logger);
  return {
    processed: tilopay.processed,
    confirmed: tilopay.confirmed,
    markedFailed: tilopay.markedFailed,
    stillPending: tilopay.stillPending,
    providerErrors: tilopay.providerErrors,
    errors: [],
  };
}

async function reconcilePayPal(
  config: BookingApiConfig,
  logger: ObservabilityLogger,
  poolSecrets: BookingSecretProvider
): Promise<ReconciliationResult> {
  await ensureRepositories(config, poolSecrets);

  if (!config.bookingSessions || !config.payments) {
    logger.warn("payment_reconciliation_no_repositories", {
      hasBookingSessions: !!config.bookingSessions,
      hasPayments: !!config.payments,
      note: "RDS-backed repositories could not be initialised. Worker is a no-op.",
    });
    return emptyResult();
  }

  const paypalClient = await createPayPalClient(config);

  return reconcilePendingPayments({
    payments: config.payments,
    bookingSessions: config.bookingSessions,
    paypalClient,
    logger,
    ...(config.serverConversions ? { serverConversions: config.serverConversions } : {}),
  });
}

function addResults(a: ReconciliationResult, b: ReconciliationResult): ReconciliationResult {
  return {
    processed: a.processed + b.processed,
    confirmed: a.confirmed + b.confirmed,
    markedFailed: a.markedFailed + b.markedFailed,
    stillPending: a.stillPending + b.stillPending,
    providerErrors: a.providerErrors + b.providerErrors,
    errors: [...a.errors, ...b.errors],
  };
}

async function ensureRepositories(
  config: BookingApiConfig,
  poolSecrets: BookingSecretProvider,
  options: { holds?: boolean } = {}
): Promise<void> {
  if (config.bookingSessions && config.payments && (!options.holds || config.holds)) {
    return;
  }

  // The shared pool always opens with the server's secrets.
  const pool = await getPool({ secretProvider: poolSecrets });
  if (!config.bookingSessions) {
    config.bookingSessions = new RdsBookingSessionRepository(pool, clientFor(config).id);
  }
  if (!config.payments) {
    config.payments = new RdsPaymentRepository(pool, clientFor(config).id);
  }
  if (options.holds && !config.holds) {
    config.holds = new RdsHoldRepository(pool, clientFor(config).id);
  }
}

function emptyResult(): ReconciliationResult {
  return {
    processed: 0,
    confirmed: 0,
    markedFailed: 0,
    stillPending: 0,
    providerErrors: 0,
    errors: [],
  };
}
