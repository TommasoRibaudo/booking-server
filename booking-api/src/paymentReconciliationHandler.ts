import { clientFor, paymentProviderFor } from "./clients";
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
  const provider = paymentProviderFor(clientFor(config));

  // A Tilopay client: its own lookup, against Tilopay (tilopayPayments.ts).
  if (provider === "tilopay") {
    await ensureRepositories(config, poolSecrets, { holds: true });
    if (!config.bookingSessions || !config.payments || !config.holds) {
      logger.warn("payment_reconciliation_no_repositories", { provider });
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

  // Anything other than PayPal from here on has nothing to reconcile: no
  // credentials, and no payment to check.
  if (provider !== "paypal") {
    logger.info("payment_reconciliation_skipped", { reason: "client_not_on_paypal" });
    return emptyResult();
  }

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
