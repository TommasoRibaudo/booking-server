/**
 * Secrets for every client except the default one (Kalawala).
 *
 * Kalawala keeps its single Secrets Manager entry
 * (BOOKING_API_SECRETS_MANAGER_SECRET_ID) in its existing format. Nothing here
 * reads it for Kalawala: configForClient hands Kalawala the original provider.
 *
 * Each other client has its own entry, named `<prefix><client id>`, where the
 * prefix comes from BOOKING_API_CLIENT_SECRETS_ID_PREFIX
 * (e.g. "booking-server/prod/client/"). The entry holds only that business's
 * credentials:
 *   smoobuApiKey, smoobuApiSecret, smoobuWebhookSecret,
 *   paypalClientId, paypalClientSecret, paypalWebhookId,
 *   portalSessionSecret
 *   and optionally captchaSecretKey, ga4ApiSecret, metaCapiAccessToken.
 *
 * Two values are server-wide and still come from the default entry: the
 * database connection string (there is one database) and the booking
 * encryption key. Nothing else is ever inherited from Kalawala. An optional
 * value missing from a client's entry stays missing.
 */

import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { ApiError } from "./http/errors";
import { BookingProviderSecrets, BookingSecretProvider, FieldErrors } from "./types";

const REQUIRED_CLIENT_FIELDS = [
  "smoobuApiKey",
  "smoobuApiSecret",
  "smoobuWebhookSecret",
  "paypalClientId",
  "paypalClientSecret",
  "paypalWebhookId",
  "portalSessionSecret",
] as const;

const OPTIONAL_CLIENT_FIELDS = ["captchaSecretKey", "ga4ApiSecret", "metaCapiAccessToken"] as const;

/** Values that belong to the server, not to a client. */
const SERVER_WIDE_FIELDS = ["rdsConnectionString", "bookingEncryptionKeyBase64"] as const;

export type ClientOwnSecrets = Pick<
  BookingProviderSecrets,
  (typeof REQUIRED_CLIENT_FIELDS)[number] | (typeof OPTIONAL_CLIENT_FIELDS)[number]
>;

/** One client's own Secrets Manager entry. */
export interface ClientSecretEntry {
  readonly source: BookingSecretProvider["source"];
  get(): Promise<ClientOwnSecrets>;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

export class AwsSdkClientSecretEntry implements ClientSecretEntry {
  readonly source = "aws-secrets-manager-sdk";
  private cached?: { value: ClientOwnSecrets; expiresAt: number };
  private client?: SecretsManagerClient;

  constructor(
    private readonly secretId: string,
    private readonly cacheTtlMs: number = DEFAULT_CACHE_TTL_MS,
    private readonly now: () => number = Date.now
  ) {}

  async get(): Promise<ClientOwnSecrets> {
    const now = this.now();
    if (this.cached && this.cached.expiresAt > now) {
      return this.cached.value;
    }

    let secretString: string | undefined;
    try {
      this.client ??= new SecretsManagerClient({
        region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1",
      });
      const response = await this.client.send(new GetSecretValueCommand({ SecretId: this.secretId }));
      secretString = response.SecretString;
    } catch {
      throw clientSecretError("secrets_unavailable", "Client secret could not be loaded.", {
        secretsManager: ["fetch_failed"],
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(secretString ?? "");
    } catch {
      throw clientSecretError("secrets_invalid", "Client secret must be valid JSON.", { secrets: ["invalid_json"] });
    }

    const value = validateClientSecrets(parsed, `secret:${this.secretId}`);
    this.cached = { value, expiresAt: now + this.cacheTtlMs };
    return value;
  }
}

export class StaticClientSecretEntry implements ClientSecretEntry {
  readonly source = "static";
  private readonly value: ClientOwnSecrets;

  constructor(value: unknown, sourceLabel = "static client secrets") {
    this.value = validateClientSecrets(value, sourceLabel);
  }

  async get(): Promise<ClientOwnSecrets> {
    return this.value;
  }
}

/** Used when no client secret entry is configured: every call fails closed with a 503. */
export class MissingClientSecretEntry implements ClientSecretEntry {
  readonly source = "missing";

  constructor(private readonly clientId: string) {}

  async get(): Promise<ClientOwnSecrets> {
    throw clientSecretError("secrets_not_configured", `Secrets for client '${this.clientId}' are not configured.`, {
      secrets: ["client_secrets_id_prefix_required"],
    });
  }
}

/**
 * A client's full secret set: its own entry plus the two server-wide values
 * from the default entry.
 */
export class ClientSecretProvider implements BookingSecretProvider {
  readonly source: BookingSecretProvider["source"];

  constructor(
    private readonly server: BookingSecretProvider,
    private readonly entry: ClientSecretEntry
  ) {
    this.source = entry.source;
  }

  async getSecrets(): Promise<BookingProviderSecrets> {
    const [server, own] = await Promise.all([this.server.getSecrets(), this.entry.get()]);

    // Token keys are derived from portalSessionSecret. A copied value would let
    // one client's portal and staff tokens be re-signed for another.
    if (own.portalSessionSecret === server.portalSessionSecret) {
      throw clientSecretError("secrets_invalid", "Client secret reuses the default client's portal secret.", {
        portalSessionSecret: ["must_differ_from_default_client"],
      });
    }

    const result = { ...own } as BookingProviderSecrets;
    for (const field of SERVER_WIDE_FIELDS) {
      result[field] = server[field];
    }
    return result;
  }
}

export function validateClientSecrets(value: unknown, sourceLabel = "client secrets"): ClientOwnSecrets {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw clientSecretError("secrets_invalid", "Client secret must be a JSON object.", { secrets: ["object_required"] });
  }

  const body = value as Record<string, unknown>;
  const errors: FieldErrors = {};
  const result: Partial<ClientOwnSecrets> = {};

  for (const field of REQUIRED_CLIENT_FIELDS) {
    const raw = body[field];
    if (typeof raw !== "string" || raw.trim().length === 0) {
      errors[field] = ["required"];
    } else if (raw.trim().length < 16) {
      errors[field] = ["too_short"];
    } else {
      result[field] = raw.trim();
    }
  }

  for (const field of OPTIONAL_CLIENT_FIELDS) {
    const raw = body[field];
    if (typeof raw === "string" && raw.trim()) {
      result[field] = raw.trim();
    } else if (raw !== undefined && raw !== null && typeof raw !== "string") {
      errors[field] = ["string_required"];
    }
  }

  // A client entry must not carry server-wide values: they would be ignored,
  // and their presence means the entry was copied from the default one.
  for (const field of SERVER_WIDE_FIELDS) {
    if (body[field] !== undefined) {
      errors[field] = ["not_allowed_in_client_secret"];
    }
  }

  if (Object.keys(errors).length > 0) {
    throw clientSecretError("secrets_invalid", `Client secret '${sourceLabel}' is invalid.`, errors);
  }

  return result as ClientOwnSecrets;
}

function clientSecretError(code: string, message: string, fieldErrors: FieldErrors): ApiError {
  return new ApiError(503, code, message, { fieldErrors, retryable: true });
}
