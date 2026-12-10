/**
 * propertyAdminHandler.ts — Lambda entry point for `npm run property`
 * (propertyAdmin.ts). Invoked by hand, never on a schedule:
 *
 *   { "client": "kalawala", "command": "status" }
 *   { "client": "jaco", "command": "onboard", "smoobuApartmentId": 123, "slug": "CasaJenga", "thumbnailUrl": "https://…" }
 *   { "client": "jaco", "command": "link", "slug": "CasaJenga", "smoobuApartmentId": 456 }
 *
 * Like the migration Lambda it sits in the VPC, because RDS admits nobody else.
 * The client need not be enabled for public traffic: its homes are onboarded
 * before its site goes live.
 */

import { getClient } from "./clients";
import { configForClient } from "./clientConfig";
import { loadConfig } from "./config";
import { getPool } from "./db";
import { createObservability } from "./observability";
import { PropertyCommand, PropertyCommandError, runPropertyCommand } from "./propertyAdmin";
import { getSmoobuApartments } from "./smoobuApartments";
import { createSmoobuClient } from "./smoobuClient";

export type PropertyAdminEvent = PropertyCommand & { client?: string };

export interface PropertyAdminResult {
  ok: boolean;
  client?: string;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export async function handler(event: PropertyAdminEvent): Promise<PropertyAdminResult> {
  const base = loadConfig();
  const logger = createObservability(base.observability).createLogger({ worker: "property-admin" });
  const clientId = event?.client;
  const client = clientId ? getClient(clientId) : undefined;
  if (!client) {
    return { ok: false, error: { code: "unknown_client", message: `Unknown client '${clientId ?? ""}'.` } };
  }

  try {
    const config = configForClient(base, client);
    const pool = await getPool({ secretProvider: base.secrets });
    const smoobu = await createSmoobuClient(config);
    const { client: _client, ...command } = event;

    const result = await runPropertyCommand(pool, client.id, {
      listApartments: async () => (await getSmoobuApartments(config, { logger, force: true }))?.apartments,
      getApartment: async (apartmentId) => {
        try {
          return (await smoobu.getApartment(apartmentId)).data;
        } catch (error) {
          logger.warn("property_admin_apartment_details_failed", { apartmentId, error: String(error) });
          return undefined;
        }
      },
    }, command as PropertyCommand);

    // Writes are logged so the change has a trail besides the operator's terminal.
    if (!("dryRun" in result) && command.command !== "status") {
      logger.info("property_admin_change", { client: client.id, command: command.command, ...result });
    }
    return { ok: true, client: client.id, result };
  } catch (error) {
    if (error instanceof PropertyCommandError) {
      return { ok: false, client: client.id, error: { code: error.code, message: error.message } };
    }
    logger.error("property_admin_failed", { client: client.id, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, client: client.id, error: { code: "internal_error", message: error instanceof Error ? error.message : String(error) } };
  }
}
