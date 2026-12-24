import { clientFor } from "./clients";
import type { ClientConfig } from "./clients/types";
import { configForClient, enabledClients } from "./clientConfig";
import type { ClientSecretEntry } from "./clientSecrets";
import { loadConfig } from "./config";
import { AbuseGuard } from "./abuseProtection";
import { ApiError } from "./http/errors";
import { RdsBookingSessionRepository } from "./bookingSessions";
import { getPool } from "./db";
import { RdsHoldRepository } from "./holds";
import { RdsPaymentRepository } from "./payments";
import { RdsWebhookEventRepository } from "./paypalWebhooks";
import { RdsPortalSessionRepository } from "./portalSessions";
import { RdsPropertyCatalogRepository, refreshPropertyCatalog } from "./propertyCatalogStore";
import { assertRouteHardening, Router } from "./http/router";
import { createObservability } from "./observability";
import {
  getClientIp,
  getCorrelationId,
  getHeader,
  getMethod,
  getPath,
  getQuery,
  getRawBody,
  getUserAgent,
  normalizeHeaders,
  parseJsonBody,
  redactPathForLogs,
} from "./http/request";
import { buildHeaders, errorResponse, optionsResponse } from "./http/response";
import { createRouter } from "./routes";
import {
  ApiResponse,
  BookingApiConfig,
  BookingSecretProvider,
  HttpMethod,
  LambdaHttpRequest,
  ObservabilityLogger,
  RouteRequest,
} from "./types";
import type { AbuseProtectionPolicyName } from "./types";

// Holds the in-flight or resolved repository initialisation promise so that
// concurrent requests that arrive before the first pool connection completes
// all await the same Promise rather than each spawning a separate getPool() call.
const repositoryInitializationByConfig = new WeakMap<BookingApiConfig, Promise<void>>();

/** Everything a request needs that differs per client. */
interface ClientRuntime {
  config: BookingApiConfig;
  router: Router;
  abuseGuard: AbuseGuard;
  /** Unset for the default client (Kalawala). */
  clientId?: string;
}

export interface BookingApiHandlerOptions {
  /** Test seam: the client registry (defaults to src/clients). */
  clients?: readonly ClientConfig[];
  /** Test seam: replaces the Secrets Manager entry of a client, by client id. */
  clientSecretEntries?: Readonly<Record<string, ClientSecretEntry>>;
  /** Test seam: values laid over a client's derived config (e.g. in-memory repositories), by client id. */
  clientConfigOverrides?: Readonly<Record<string, Partial<BookingApiConfig>>>;
  /**
   * Open the database for routes that need only the property catalog (the
   * calendar). Defaults to true when the handler builds its own config from the
   * environment (the Lambda and the dev server) and false when a test passes one.
   */
  openCatalogDatabase?: boolean;
}

/** `/api/c/<client id>/<rest>`; the id follows the clients.id check constraint. */
const CLIENT_PATH = /^\/api\/c\/([a-z][a-z0-9-]{1,39})(\/.*)?$/;

function createRuntime(config: BookingApiConfig, clientId?: string): ClientRuntime {
  return {
    config,
    router: createRouter(config),
    abuseGuard: new AbuseGuard(config.abuseProtection, Date.now, config.secrets),
    ...(clientId ? { clientId } : {}),
  };
}

/**
 * Kalawala is served on the original paths (`/api/...`), exactly as before.
 *
 * Every other enabled client (BOOKING_API_ENABLED_CLIENTS) is served on
 * `/api/c/<id>/...`. The prefix is stripped and the rest is matched against
 * that client's own router. The router is built from configForClient, so it
 * has the client's secrets, settings, repositories, CAPTCHA and rate-limit
 * buckets. Route patterns stay `/api/...`, so per-route logic is unchanged.
 *
 * A `/api/c/...` path whose client isn't enabled is handed to Kalawala's router
 * unchanged, which answers 404 "Endpoint not found." as it always has.
 */
export function createBookingApiHandler(config?: BookingApiConfig, options: BookingApiHandlerOptions = {}) {
  const runtimeConfig: BookingApiConfig = { ...(config ?? loadConfig()) };
  const openCatalogDatabase = options.openCatalogDatabase ?? config === undefined;
  const defaultRuntime = createRuntime(runtimeConfig);
  const observability = createObservability(runtimeConfig.observability);
  const clientsById = new Map(enabledClients(runtimeConfig, options.clients).map((client) => [client.id, client]));
  const clientRuntimes = new Map<string, ClientRuntime>();

  function resolveRuntime(fullPath: string): { runtime: ClientRuntime; routedPath: string } {
    const match = CLIENT_PATH.exec(fullPath);
    const client = match ? clientsById.get(match[1] as string) : undefined;
    if (!match || !client) {
      return { runtime: defaultRuntime, routedPath: fullPath };
    }

    let runtime = clientRuntimes.get(client.id);
    if (!runtime) {
      const secretEntry = options.clientSecretEntries?.[client.id];
      const derived = configForClient(runtimeConfig, client, secretEntry ? { secretEntry } : {});
      const overrides = options.clientConfigOverrides?.[client.id];
      runtime = createRuntime(overrides ? { ...derived, ...overrides } : derived, client.id);
      clientRuntimes.set(client.id, runtime);
    }
    return { runtime, routedPath: `/api${match[2] ?? ""}` };
  }

  return async function bookingApiHandler(event: LambdaHttpRequest): Promise<ApiResponse> {
    const startedAtMs = Date.now();
    const headers = normalizeHeaders(event.headers);
    const correlationId = getCorrelationId(headers);
    const fullPath = getPath(event);
    const { runtime, routedPath } = resolveRuntime(fullPath);
    const { config: requestConfig, router, abuseGuard, clientId } = runtime;
    const responseHeaders = buildHeaders(requestConfig, correlationId, getHeader(headers, "origin"));
    let method: HttpMethod = "GET";
    let path = "/";
    let routePattern: string | undefined;
    let abusePolicy: AbuseProtectionPolicyName | undefined;
    let response: ApiResponse | undefined;
    let errorForLog: unknown;
    // Set once the abuse guard has counted this request.
    let countedRequest: RouteRequest | undefined;

    try {
      method = getMethod(event);
      if (method === "OPTIONS") {
        response = optionsResponse(responseHeaders);
        return response;
      }

      // Only ever used for logs and metrics; routing uses routedPath.
      path = redactPathForLogs(fullPath);
      const query = getQuery(event);
      const { route, pathParams } = router.match({ method, path: routedPath });
      routePattern = route.pattern;
      abusePolicy = route.options.abuseProtection;
      const rawBody = getRawBody(event, requestConfig.maxBodyBytes);
      const body = parseJsonBody(
        rawBody,
        headers,
        route.options.requireJsonBody ?? false,
        route.options.allowFormEncodedBody ?? false,
        route.options.allowAnyBody ?? false
      );

      const request: RouteRequest = {
        method,
        path: routedPath,
        headers,
        responseHeaders,
        query,
        pathParams,
        body,
        rawBody,
        correlationId,
        clientIp: getClientIp(event),
        userAgent: getUserAgent(event, headers),
        awsRequestId: event.requestContext?.requestId,
        observability: observability.createRouteObservability({
          correlationId,
          awsRequestId: event.requestContext?.requestId,
          method,
          path,
          route: route.pattern,
          ...(clientId ? { client: clientId } : {}),
        }),
      };

      assertRouteHardening(request, route.options);
      await abuseGuard.assertAllowed(request, route.options.abuseProtection);
      countedRequest = request;
      // The pool always opens with the server's own secrets, so one client's
      // broken secret entry can never fail the shared pool.
      await ensurePersistenceRepositories(requestConfig, route.pattern, body, runtimeConfig.secrets);
      if (openCatalogDatabase && CATALOG_ROUTES.has(route.pattern)) {
        await ensureCatalogRepository(requestConfig, runtimeConfig.secrets, request.observability.logger);
      }
      // Set by the step above wherever the database is open; otherwise a no-op
      // and the client's built-in list is used.
      await refreshPropertyCatalog(requestConfig, request.observability.logger);

      response = await route.handler(request);
      return response;
    } catch (error) {
      errorForLog = error;
      if (countedRequest && error instanceof ApiError) {
        abuseGuard.forgive(countedRequest, abusePolicy, error.code);
      }
      response = errorResponse(error, responseHeaders, correlationId);
      return response;
    } finally {
      observability.recordHttpRequest({
        correlationId,
        method,
        path,
        routePattern,
        abusePolicy,
        statusCode: response?.statusCode ?? 500,
        durationMs: Date.now() - startedAtMs,
        clientIp: getClientIp(event),
        userAgent: getUserAgent(event, headers),
        awsRequestId: event.requestContext?.requestId,
        error: errorForLog,
        ...(clientId ? { client: clientId } : {}),
      });
    }
  };
}

function persistenceRepositoriesRequired(routePattern: string, body: unknown): boolean {
  if (routePattern === "/api/webhooks/smoobu") {
    return !isSmoobuRatesOnlyWebhook(body);
  }

  return (
    routePattern === "/api/search" ||
    routePattern === "/api/holds" ||
    routePattern === "/api/deposit-holds" ||
    isExistingHoldRoute(routePattern) ||
    isStaffDepositReviewRoute(routePattern) ||
    isPayPalOrderRoute(routePattern) ||
    isPayPalCaptureRoute(routePattern) ||
    routePattern === "/api/deposit-handoff" ||
    routePattern === "/api/deposit-handoff/events" ||
    routePattern === "/api/deposit-receipt/upload-url" ||
    routePattern === "/api/deposit-receipt/confirm" ||
    routePattern === "/api/webhooks/paypal" ||
    isTilopayRoute(routePattern) ||
    routePattern === "/api/portal/login" ||
    routePattern === "/api/portal/reservation/:reservationPublicId" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/help-request" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/cancellation-request" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/cancel" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/guests"
  );
}

async function ensurePersistenceRepositories(
  config: BookingApiConfig,
  routePattern: string,
  body: unknown,
  poolSecrets: BookingSecretProvider = config.secrets
): Promise<void> {
  if (!persistenceRepositoriesRequired(routePattern, body)) {
    return;
  }

  const holdsRequired = holdRepositoryRequired(routePattern, body);
  const paymentsRequired = paymentRepositoryRequired(routePattern);
  const webhookEventsRequired = webhookEventRepositoryRequired(routePattern, body);
  if (
    config.bookingSessions &&
    (!holdsRequired || config.holds) &&
    (!paymentsRequired || config.payments) &&
    (!webhookEventsRequired || config.webhookEvents)
  ) {
    return;
  }

  // Reuse an existing in-flight initialisation promise so concurrent requests
  // that arrive before the pool is ready all await the same work rather than
  // each calling getPool() independently.
  let initPromise = repositoryInitializationByConfig.get(config);
  if (!initPromise) {
    initPromise = getPool({ secretProvider: poolSecrets }).then((pool) => {
      if (!config.bookingSessions) {
        config.bookingSessions = new RdsBookingSessionRepository(pool, clientFor(config).id);
      }
      if (!config.holds) {
        config.holds = new RdsHoldRepository(pool, clientFor(config).id);
      }
      if (!config.payments) {
        config.payments = new RdsPaymentRepository(pool, clientFor(config).id);
      }
      if (!config.webhookEvents) {
        config.webhookEvents = new RdsWebhookEventRepository(pool, clientFor(config).id);
      }
      if (!config.portalSessions) {
        config.portalSessions = new RdsPortalSessionRepository(pool, clientFor(config).id);
      }
      if (!config.propertyCatalog) {
        config.propertyCatalog = new RdsPropertyCatalogRepository(pool, clientFor(config).id);
      }
    }).catch((err) => {
      // Remove the failed promise so the next request retries pool initialization.
      repositoryInitializationByConfig.delete(config);
      throw err;
    });
    repositoryInitializationByConfig.set(config, initPromise);
  }

  await initPromise;
}

/** Routes that read only the catalog: they open the database for it alone. */
const CATALOG_ROUTES = new Set(["/api/calendar/:apartmentSlug", "/api/properties"]);

/**
 * The calendar and the property list need the catalog (which homes exist, which apartment each is
 * linked to) but no other repository. Opening the database must not cost the
 * route its availability: on failure it carries on with the catalog it has.
 */
async function ensureCatalogRepository(
  config: BookingApiConfig,
  poolSecrets: BookingSecretProvider,
  logger: ObservabilityLogger
): Promise<void> {
  if (config.propertyCatalog) {
    return;
  }
  try {
    const pool = await getPool({ secretProvider: poolSecrets });
    config.propertyCatalog ??= new RdsPropertyCatalogRepository(pool, clientFor(config).id);
    // The sync reports upcoming website stays on a home it finds deleted.
    config.holds ??= new RdsHoldRepository(pool, clientFor(config).id);
  } catch (error) {
    logger.warn("property_catalog_database_unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Reopening a hold from its email link, and giving it up to change payment method. */
function isExistingHoldRoute(routePattern: string): boolean {
  return (
    routePattern === "/api/holds/:bookingSessionId" || routePattern === "/api/holds/:bookingSessionId/release"
  );
}

function isStaffDepositReviewRoute(routePattern: string): boolean {
  return (
    routePattern === "/api/staff/deposit-review/:token" || routePattern === "/api/staff/deposit-review"
  );
}

function holdRepositoryRequired(routePattern: string, body: unknown): boolean {
  if (routePattern === "/api/webhooks/smoobu") {
    return !isSmoobuRatesOnlyWebhook(body);
  }

  return (
    routePattern === "/api/holds" ||
    routePattern === "/api/deposit-holds" ||
    isExistingHoldRoute(routePattern) ||
    isStaffDepositReviewRoute(routePattern) ||
    isPayPalOrderRoute(routePattern) ||
    isPayPalCaptureRoute(routePattern) ||
    routePattern === "/api/deposit-receipt/confirm" ||
    routePattern === "/api/webhooks/paypal" ||
    isTilopayRoute(routePattern) ||
    routePattern === "/api/portal/reservation/:reservationPublicId" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/help-request" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/cancellation-request" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/cancel" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/guests"
  );
}

function paymentRepositoryRequired(routePattern: string): boolean {
  return (
    routePattern === "/api/holds/:bookingSessionId/release" ||
    isPayPalOrderRoute(routePattern) ||
    isPayPalCaptureRoute(routePattern) ||
    routePattern === "/api/webhooks/paypal" ||
    isTilopayRoute(routePattern) ||
    routePattern === "/api/portal/reservation/:reservationPublicId" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/help-request" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/cancellation-request" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/cancel" ||
    routePattern === "/api/portal/reservation/:reservationPublicId/guests"
  );
}

function webhookEventRepositoryRequired(routePattern: string, body: unknown): boolean {
  if (routePattern === "/api/webhooks/smoobu") {
    return !isSmoobuRatesOnlyWebhook(body);
  }

  return routePattern === "/api/webhooks/paypal" || routePattern === "/api/webhooks/tilopay";
}

/** Tilopay's routes; they exist only for clients on Tilopay (routes.ts). */
function isTilopayRoute(routePattern: string): boolean {
  return (
    routePattern === "/api/tilopay/order" ||
    routePattern === "/api/tilopay/confirm" ||
    routePattern === "/api/webhooks/tilopay"
  );
}

function isPayPalOrderRoute(routePattern: string): boolean {
  return (
    routePattern === "/api/paypal/order" ||
    routePattern === "/api/bookings/:bookingSessionId/paypal/create-order"
  );
}

function isPayPalCaptureRoute(routePattern: string): boolean {
  return (
    routePattern === "/api/paypal/capture" ||
    routePattern === "/api/bookings/:bookingSessionId/paypal/capture"
  );
}

function isSmoobuRatesOnlyWebhook(body: unknown): boolean {
  return Boolean(
    body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as { action?: unknown }).action === "updateRates"
  );
}
