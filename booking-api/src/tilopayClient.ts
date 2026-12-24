/**
 * Tilopay (tilopay.com), the card gateway of clients whose `payments.provider`
 * is "tilopay" (Jaco). Built from Tilopay's developer docs
 * (tilopay.com/developers, last verified 2026-10) and its official WooCommerce
 * plugin v3.1.4, before any Tilopay account was connected. Everything marked
 * UNCONFIRMED needs checking on the first live test.
 *
 * - One host for test and production (https://app.tilopay.com/api/v1/). Test
 *   mode is a switch on the merchant account, not a URL or credential, so the
 *   server checks each transaction's `environment` against the client's
 *   `settings.tilopay.environment` before trusting it (tilopayPayments.ts).
 * - POST /login {apiuser, password} → bearer token valid 24 hours, cached here.
 * - POST /processPayment → `url` of the hosted payment page. `type` "100" is
 *   success; HTTP 200 alone isn't (Tilopay answers errors with 200 too).
 * - POST /consult {key, orderNumber} → every attempt for that order number.
 *   This is the authority on whether a guest paid: the return redirect and the
 *   webhook are only hints until consult agrees.
 *
 * The rest of the server talks to the `TilopayGateway` interface, so tests and
 * local runs swap in a fake, and the live client changes nothing else.
 */

import { createHmac, timingSafeEqual } from "crypto";
import type { BookingLanguage } from "./bookingSessions";
import { ApiError } from "./http/errors";
import type { BookingApiConfig } from "./types";

export const DEFAULT_TILOPAY_BASE_URL = "https://app.tilopay.com/api/v1";
const DEFAULT_TIMEOUT_MS = 15_000;
/** Refresh the 24-hour token this long before it runs out. */
const TOKEN_REFRESH_MARGIN_MS = 10 * 60 * 1000;

// ─── Domain types ────────────────────────────────────────────────────────────

export interface TilopayCredentials {
  /** The integration's API key ("key"): sent in every request body, and part of the return-hash key. */
  apiKey: string;
  apiUser: string;
  apiPassword: string;
}

/** The cardholder's address, as the guest typed it in checkout. */
export interface TilopayBillingAddress {
  address: string;
  city: string;
  /** State, province or region: a name or a code, Tilopay matches both. */
  state: string;
  /** Not every country has them. */
  postalCode?: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
}

export interface TilopayPaymentInput {
  /** Our order number. One per booking: retries reuse it, and consult lists every attempt. */
  orderNumber: string;
  amountCents: number;
  currency: string;
  /** Where Tilopay sends the guest back, paid or not (GET). */
  redirectUrl: string;
  /** Where Tilopay posts the result once. Omitted when the server has no public base URL. */
  webhookUrl?: string;
  language: BookingLanguage;
  customer: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    /** ISO 3166-1 alpha-2. */
    country: string;
  };
  /** Unset: "N/A" and the guest's country, and Tilopay's page asks for the address itself. */
  billingAddress?: TilopayBillingAddress;
}

export type TilopayEnvironment = "test" | "production";

/** One attempt to pay an order, as consult reports it. */
export interface TilopayTransaction {
  /** Tilopay's transaction id (`id_tilopay`, `tpt` on the return). */
  transactionId: string;
  orderNumber: string;
  /** `code` "1". */
  approved: boolean;
  code: string;
  /** Integer cents, from consult's decimal string. */
  amountCents: number;
  currency: string;
  authCode: string;
  /** From consult's `environment` ("Test" or a production value); unknown when absent. */
  environment: TilopayEnvironment | "unknown";
  description: string;
}

/** What the rest of the server needs from Tilopay. */
export interface TilopayGateway {
  createPayment(input: TilopayPaymentInput): Promise<{ paymentUrl: string }>;
  /** Every attempt made for this order number, oldest first. [] when Tilopay knows none. */
  consult(orderNumber: string): Promise<TilopayTransaction[]>;
}

export class TilopayProviderError extends ApiError {
  readonly providerType?: string;
  readonly providerMessage?: string;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    options: { providerType?: string; providerMessage?: string; retryable?: boolean } = {}
  ) {
    super(statusCode, code, message, { retryable: options.retryable ?? statusCode >= 500 });
    this.name = "TilopayProviderError";
    this.providerType = options.providerType;
    this.providerMessage = options.providerMessage;
  }
}

// ─── HTTP client ─────────────────────────────────────────────────────────────

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface HttpTilopayClientOptions {
  credentials: TilopayCredentials;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: FetchFn;
  now?: () => number;
}

export class HttpTilopayClient implements TilopayGateway {
  private readonly credentials: TilopayCredentials;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private cachedToken?: { value: string; expiresAtMs: number };

  constructor(options: HttpTilopayClientOptions) {
    const { apiKey, apiUser, apiPassword } = options.credentials;
    if (!apiKey.trim() || !apiUser.trim() || !apiPassword.trim()) {
      throw new TilopayProviderError(503, "provider_auth_failed", "Tilopay credentials are not configured.");
    }
    this.credentials = { apiKey: apiKey.trim(), apiUser: apiUser.trim(), apiPassword: apiPassword.trim() };
    this.baseUrl = (options.baseUrl ?? DEFAULT_TILOPAY_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchFn);
    this.now = options.now ?? Date.now;
  }

  async createPayment(input: TilopayPaymentInput): Promise<{ paymentUrl: string }> {
    const body = buildProcessPaymentBody(input, this.credentials.apiKey);
    const data = await this.authorizedPost("/processPayment", body);
    const type = stringField(data, "type");
    const url = stringField(data, "url");
    if (type !== "100" || !url) {
      throw new TilopayProviderError(502, "provider_rejected", "Tilopay did not create the payment.", {
        providerType: type,
        providerMessage: stringField(data, "message"),
      });
    }
    // The local mock (scripts/mockProviders.js) serves its page over http.
    const localMock = /^http:\/\/localhost[:/]/.test(this.baseUrl);
    if (!url.startsWith("https://") && !(localMock && url.startsWith("http://localhost"))) {
      throw new TilopayProviderError(502, "provider_invalid_response", "Tilopay returned a payment page that isn't https.");
    }
    return { paymentUrl: withPageLanguage(url, input.language) };
  }

  async consult(orderNumber: string): Promise<TilopayTransaction[]> {
    const data = await this.authorizedPost("/consult", { key: this.credentials.apiKey, orderNumber });
    const type = stringField(data, "type");
    const response = (data as { response?: unknown }).response;
    if (type !== "200" && !Array.isArray(response)) {
      // UNCONFIRMED: how consult reports an order number it has never seen.
      // Treated as "no attempts" when Tilopay says so plainly, otherwise an error.
      const message = stringField(data, "message");
      if (/not\s*(be\s*)?found|no\s+existe|does not exist/i.test(message)) {
        return [];
      }
      throw new TilopayProviderError(502, "provider_invalid_response", "Tilopay could not look up the order.", {
        providerType: type,
        providerMessage: message,
      });
    }
    return (Array.isArray(response) ? response : [])
      .map(parseConsultItem)
      .filter((item) => isSameTilopayOrder(item.orderNumber, orderNumber))
      .map((item) => ({ ...item, orderNumber }));
  }

  // ── Auth ────────────────────────────────────────────────────────────────

  private async token(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAtMs - TOKEN_REFRESH_MARGIN_MS > this.now()) {
      return this.cachedToken.value;
    }
    const response = await this.post("/login", { apiuser: this.credentials.apiUser, password: this.credentials.apiPassword }, {});
    const data = await readJson(response);
    const token = stringField(data, "access_token");
    if (!response.ok || !token) {
      throw new TilopayProviderError(503, "provider_auth_failed", "Tilopay login failed.", {
        providerMessage: stringField(data, "error") || stringField(data, "message"),
      });
    }
    const expiresIn = Number((data as { expires_in?: unknown }).expires_in);
    this.cachedToken = {
      value: token,
      expiresAtMs: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 86_400) * 1000,
    };
    return token;
  }

  private async authorizedPost(path: string, body: Record<string, unknown>): Promise<unknown> {
    let response = await this.post(path, body, { Authorization: `bearer ${await this.token()}` });
    if (response.status === 401) {
      // Expired or revoked early: log in again once.
      this.cachedToken = undefined;
      response = await this.post(path, body, { Authorization: `bearer ${await this.token()}` });
    }
    const data = await readJson(response);
    if (!response.ok) {
      throw new TilopayProviderError(
        response.status >= 500 ? 503 : 502,
        response.status >= 500 ? "provider_unavailable" : "provider_rejected",
        "Tilopay refused the request.",
        { providerType: stringField(data, "type"), providerMessage: stringField(data, "message") }
      );
    }
    return data;
  }

  private async post(path: string, body: Record<string, unknown>, headers: Record<string, string>) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const isAbort = error instanceof Error && error.name === "AbortError";
      throw new TilopayProviderError(503, isAbort ? "provider_timeout" : "provider_unavailable", "Tilopay is temporarily unavailable.");
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────────

const gatewayCache = new WeakMap<BookingApiConfig, TilopayGateway>();

/**
 * The client's Tilopay gateway, built from its own secrets. One per config, so
 * the token is reused. `config.tilopayGateway` (tests) replaces it.
 */
export async function createTilopayGateway(config: BookingApiConfig): Promise<TilopayGateway> {
  if (config.tilopayGateway) return config.tilopayGateway;
  const cached = gatewayCache.get(config);
  if (cached) return cached;

  const secrets = await config.secrets.getSecrets();
  const gateway = new HttpTilopayClient({
    credentials: {
      apiKey: secrets.tilopayApiKey ?? "",
      apiUser: secrets.tilopayApiUser ?? "",
      apiPassword: secrets.tilopayApiPassword ?? "",
    },
    // TILOPAY_BASE_URL points every Tilopay client at the local mock
    // (scripts/mockProviders.js); never set in AWS.
    ...((config.client?.settings?.tilopay?.baseUrl ?? process.env.TILOPAY_BASE_URL)
      ? { baseUrl: config.client?.settings?.tilopay?.baseUrl ?? process.env.TILOPAY_BASE_URL }
      : {}),
  });
  gatewayCache.set(config, gateway);
  return gateway;
}

// ─── Payloads ────────────────────────────────────────────────────────────────

/** Integer cents as Tilopay's amount string: "1234.50", dot, no thousands separator. */
export function tilopayAmount(amountCents: number): string {
  return (amountCents / 100).toFixed(2);
}

/** Tilopay's decimal amount string back to integer cents; NaN when it isn't one. */
export function parseTilopayAmountCents(value: string): number {
  const cleaned = value.replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    return Number.NaN;
  }
  return Math.round(Number(cleaned) * 100);
}

export function buildProcessPaymentBody(input: TilopayPaymentInput, apiKey: string): Record<string, string> {
  const { customer, billingAddress } = input;
  // Every billTo field is required by Tilopay. With a real address its page shows
  // only the card fields. It accepts "N/A", or a state it doesn't know in that
  // country, but then asks the guest for everything itself (seen 2026-12-23). A
  // missing second line or postal code is fine.
  const notCollected = "N/A";
  return {
    key: apiKey,
    amount: tilopayAmount(input.amountCents),
    currency: input.currency.toUpperCase(),
    orderNumber: input.orderNumber,
    redirect: input.redirectUrl,
    capture: "1",
    subscription: "0",
    platform: "api",
    hashVersion: "V2",
    // Undocumented; the official plugin sends a locale. It does not set the
    // page's language: withPageLanguage does.
    lang: input.language === "es" ? "es" : "en",
    billToFirstName: customer.firstName,
    billToLastName: customer.lastName,
    billToAddress: billingAddress?.address ?? notCollected,
    billToAddress2: notCollected,
    billToCity: billingAddress?.city ?? notCollected,
    billToState: billingAddress?.state ?? notCollected,
    billToZipPostCode: billingAddress?.postalCode ?? notCollected,
    billToCountry: (billingAddress?.country ?? customer.country).toUpperCase(),
    billToTelephone: customer.phone,
    billToEmail: customer.email,
    ...(input.webhookUrl ? { webhook: input.webhookUrl } : {}),
  };
}

/**
 * Tilopay's page follows the browser's language unless the URL carries `lng`
 * (undocumented, seen 2026-12-23). It has Spanish and English only.
 */
function withPageLanguage(url: string, language: BookingLanguage): string {
  return `${url}${url.includes("?") ? "&" : "?"}lng=${language === "es" ? "es" : "en"}`;
}

/**
 * Consult reports our order number behind a prefix of Tilopay's own, undocumented
 * ("PFC033864-KWL-FXM6PQLB", seen on the first test payment, 2026-12-23). Accept
 * the bare number or that one prefix, never a partial match.
 */
function isSameTilopayOrder(reported: string, orderNumber: string): boolean {
  if (!orderNumber) return false;
  if (reported === orderNumber) return true;
  const prefix = reported.endsWith(`-${orderNumber}`) ? reported.slice(0, -(orderNumber.length + 1)) : "";
  return /^[A-Za-z0-9]+$/.test(prefix);
}

function parseConsultItem(item: unknown): TilopayTransaction {
  const code = stringField(item, "code");
  const environment = stringField(item, "environment").toLowerCase();
  return {
    transactionId: stringField(item, "id_tilopay"),
    orderNumber: stringField(item, "orderNumber"),
    approved: code === "1",
    code,
    amountCents: parseTilopayAmountCents(stringField(item, "amount")),
    currency: stringField(item, "currency").toUpperCase(),
    authCode: stringField(item, "auth"),
    // UNCONFIRMED: the production value. Docs show only "Test".
    environment: environment === "test" ? "test" : environment ? "production" : "unknown",
    description: stringField(item, "response"),
  };
}

// ─── Return and webhook ──────────────────────────────────────────────────────

/** What Tilopay appends to the redirect URL (and posts to the webhook). */
export interface TilopayReturn {
  /** "1" approved; anything else is not (the plugin also knows "Pending"). */
  code: string;
  description: string;
  auth: string;
  /** Our orderNumber. */
  order: string;
  /** Tilopay's transaction id. */
  tpt: string;
  orderHash: string;
  /** The plugin's sign of a guest who cancelled on Tilopay's page. UNCONFIRMED for the API. */
  cancelled: boolean;
}

export function parseTilopayReturn(params: URLSearchParams | Record<string, unknown>): TilopayReturn {
  const get = (name: string): string => {
    const value = params instanceof URLSearchParams ? params.get(name) : params[name];
    return value === undefined || value === null ? "" : String(value).trim();
  };
  return {
    code: get("code"),
    description: get("description"),
    auth: get("auth"),
    order: get("order"),
    tpt: get("tpt") || get("tilopay-transaction"),
    orderHash: get("OrderHash") || get("orderHash"),
    cancelled: get("wp_cancel") === "yes",
  };
}

/**
 * PHP's number_format($x, 2): two decimals, dot, comma thousands separator
 * ("1,234.50"). The official plugin hashes the amount in this form.
 * UNCONFIRMED: that Tilopay's own hash uses the comma for amounts of 1,000 or
 * more. Check with a live payment of at least 1,000.
 */
export function phpNumberFormat2(amountCents: number): string {
  const [whole, fraction] = (amountCents / 100).toFixed(2).split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
}

/** PHP http_build_query (RFC 1738): spaces as "+", everything but [A-Za-z0-9_.-*] percent-encoded. */
function phpHttpBuildQuery(params: ReadonlyArray<[string, string]>): string {
  const encode = (value: string) =>
    encodeURIComponent(value)
      .replace(/[!'()~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
      .replace(/%20/g, "+")
      .replace(/%2A/g, "*");
  return params.map(([key, value]) => `${encode(key)}=${encode(value)}`).join("&");
}

/**
 * The V2 `OrderHash` Tilopay puts on the return and the webhook. Tilopay
 * calls the algorithm private; this is what its official WooCommerce plugin
 * computes (WCTilopay.php, computed_customer_hash):
 *
 *   HMAC-SHA256, hex, keyed "<tpt>|<api key>|<api password>", over
 *   http_build_query(api_Key, api_user, orderId = tpt, external_orden_id =
 *   our order number, amount = number_format(total, 2), currency,
 *   responseCode = code, auth, email = lower-cased billing email)
 *
 * UNCONFIRMED until a live payment's hash matches.
 */
export function computeTilopayOrderHash(input: {
  credentials: TilopayCredentials;
  tpt: string;
  orderNumber: string;
  amountCents: number;
  currency: string;
  code: string;
  auth: string;
  email: string;
}): string {
  const { credentials } = input;
  const key = `${input.tpt}|${credentials.apiKey}|${credentials.apiPassword}`;
  const message = phpHttpBuildQuery([
    ["api_Key", credentials.apiKey],
    ["api_user", credentials.apiUser],
    ["orderId", input.tpt],
    ["external_orden_id", input.orderNumber],
    ["amount", phpNumberFormat2(input.amountCents)],
    ["currency", input.currency.toUpperCase()],
    ["responseCode", input.code],
    ["auth", input.auth],
    ["email", input.email.trim().toLowerCase()],
  ]);
  return createHmac("sha256", key).update(message).digest("hex");
}

/** Constant-time comparison of a received OrderHash with the expected one. */
export function tilopayHashMatches(received: string, expected: string): boolean {
  const a = Buffer.from(received.trim().toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function readJson(response: { json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function stringField(value: unknown, field: string): string {
  if (!value || typeof value !== "object") return "";
  const raw = (value as Record<string, unknown>)[field];
  return raw === undefined || raw === null ? "" : String(raw).trim();
}
