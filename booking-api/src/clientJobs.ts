/**
 * Runs a scheduled job for Kalawala, then once for each other enabled client.
 *
 * - Kalawala's run is the job as it always was: the Lambda's own config, and
 *   its result is the job's return value.
 * - Each other client in BOOKING_API_ENABLED_CLIENTS then runs one at a time
 *   with its own config: secrets, Smoobu account, PayPal and repositories
 *   scoped to that client.
 * - A client that fails is logged and skipped. It never stops the others.
 * - If Kalawala's run fails, the other clients still run, and Kalawala's error
 *   is rethrown at the end so the Lambda reports the failure as before.
 *
 * With no other client enabled (prod today) this is exactly one Kalawala run.
 */

import { configForClient, enabledClients } from "./clientConfig";
import type { ClientConfig } from "./clients/types";
import type { ClientSecretEntry } from "./clientSecrets";
import type { BookingApiConfig, ObservabilityLogger } from "./types";

export interface RunForEachClientInput<T> {
  base: BookingApiConfig;
  /** Logs a client's failure. */
  logger: ObservabilityLogger;
  /** Used in the failure log message, e.g. "hold_expiry". */
  worker: string;
  /** `clientId` is unset for Kalawala's run. */
  run: (config: BookingApiConfig, clientId?: string) => Promise<T>;
  /** Test seam: the client registry. */
  clients?: readonly ClientConfig[];
  /** Test seam: client secret entries by client id. */
  clientSecretEntries?: Readonly<Record<string, ClientSecretEntry>>;
}

export async function runForEachClient<T>(input: RunForEachClientInput<T>): Promise<T> {
  const { base, logger, worker, run } = input;

  let result: T | undefined;
  let defaultFailed = false;
  let defaultError: unknown;
  try {
    result = await run(base);
  } catch (error) {
    defaultFailed = true;
    defaultError = error;
  }

  for (const client of enabledClients(base, input.clients)) {
    try {
      const secretEntry = input.clientSecretEntries?.[client.id];
      await run(configForClient(base, client, secretEntry ? { secretEntry } : {}), client.id);
    } catch (error) {
      logger.error(`${worker}_client_failed`, {
        client: client.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (defaultFailed) {
    throw defaultError;
  }
  return result as T;
}
