import { createHash } from "crypto";
import { ApiError } from "./http/errors";
import { getHeader } from "./http/request";
import {
  AbuseProtectionConfig,
  AbuseProtectionPolicyName,
  BookingSecretProvider,
  CaptchaVerifierConfig,
  HeadersMap,
  RouteRequest,
} from "./types";

// ---------------------------------------------------------------------------
// CAPTCHA verification
// ---------------------------------------------------------------------------

const HCAPTCHA_VERIFY_URL = "https://api.hcaptcha.com/siteverify";
const RECAPTCHA_VERIFY_URL = "https://www.google.com/recaptcha/api/siteverify";

const CAPTCHA_VERIFY_TIMEOUT_MS = 5_000;

/**
 * reCAPTCHA v3 never shows a puzzle: every token is "valid", and the score says
 * how human the visitor looked (0.1 is typical of a script, 0.7 to 0.9 of a
 * person). Accepting any valid token therefore stops nobody. Holds must reach
 * this score; kept below Google's suggested 0.5 because a refused guest is a
 * lost booking. Override with CAPTCHA_MIN_SCORE.
 */
export const DEFAULT_CAPTCHA_MIN_SCORE = 0.3;

/** The policies whose CAPTCHA must also reach the minimum score. */
const SCORE_ENFORCED_POLICIES: ReadonlySet<AbuseProtectionPolicyName> = new Set(["holdCreate"]);

export interface CaptchaCheck {
  /** The provider accepted the token. */
  valid: boolean;
  /** reCAPTCHA v3 only; hCaptcha and v2 tokens carry none. */
  score?: number;
}

/**
 * Verifies a CAPTCHA token against the configured provider (hCaptcha or reCAPTCHA).
 * Returns true if the token is valid, false on any failure (network error, timeout,
 * non-200 response, malformed JSON, or success !== true).
 */
export async function verifyCaptchaToken(
  token: string,
  cfg: CaptchaVerifierConfig,
  clientIp?: string,
  secretKeyOverride?: string
): Promise<boolean> {
  return (await checkCaptchaToken(token, cfg, clientIp, secretKeyOverride)).valid;
}

/** verifyCaptchaToken, plus the score the provider gave the visitor. */
export async function checkCaptchaToken(
  token: string,
  cfg: CaptchaVerifierConfig,
  clientIp?: string,
  secretKeyOverride?: string
): Promise<CaptchaCheck> {
  const secretKey = secretKeyOverride ?? cfg.secretKey;
  if (!secretKey) {
    return { valid: false };
  }

  const url =
    cfg.verifyUrl ??
    (cfg.provider === "hcaptcha" ? HCAPTCHA_VERIFY_URL : RECAPTCHA_VERIFY_URL);

  const params = new URLSearchParams({ secret: secretKey, response: token });
  if (clientIp) {
    params.set("remoteip", clientIp);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CAPTCHA_VERIFY_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: ac.signal,
    });

    if (!response.ok) {
      return { valid: false };
    }

    const json = (await response.json()) as { success?: boolean; score?: unknown };
    return {
      valid: json.success === true,
      ...(typeof json.score === "number" && Number.isFinite(json.score) ? { score: json.score } : {}),
    };
  } catch {
    // Covers AbortError (timeout), network errors, and JSON parse failures.
    return { valid: false };
  } finally {
    clearTimeout(timer);
  }
}

type RateLimitScope = "ip" | "device";

interface RateLimitRule {
  scope: RateLimitScope;
  limit: number;
  windowSeconds: number;
  captchaAfter?: number;
}

interface AbusePolicy {
  name: AbuseProtectionPolicyName;
  rules: RateLimitRule[];
}

interface Bucket {
  count: number;
  /** Attempts in `count` that failed harmlessly; see AbuseGuard.forgive. */
  forgiven: number;
  resetAtMs: number;
}

interface RuleResult {
  rule: RateLimitRule;
  count: number;
  /** `count` less the forgiven attempts: what the CAPTCHA step is judged on. */
  challengeCount: number;
  resetAtMs: number;
}

/**
 * Hold attempts that end in one of these did nothing: no hold, no call to
 * Smoobu. A guest whose price ran out while they typed their details gets two
 * or three of them in a row, and used to be met with a CAPTCHA for it (seen in
 * production, Nov and Dec 2026). They still count towards the hard limit.
 */
const FORGIVABLE_ERROR_CODES: Partial<Record<AbuseProtectionPolicyName, ReadonlySet<string>>> = {
  holdCreate: new Set(["quote_expired", "validation_failed", "invalid_booking_state"]),
};

const DEFAULT_POLICIES: Record<AbuseProtectionPolicyName, AbusePolicy> = {
  publicRead: {
    name: "publicRead",
    rules: [
      { scope: "ip", limit: 120, windowSeconds: 60 },
      { scope: "device", limit: 80, windowSeconds: 60 },
    ],
  },
  availabilitySearch: {
    name: "availabilitySearch",
    rules: [
      { scope: "ip", limit: 30, windowSeconds: 60, captchaAfter: 20 },
      { scope: "device", limit: 20, windowSeconds: 60, captchaAfter: 14 },
    ],
  },
  holdCreate: {
    name: "holdCreate",
    rules: [
      { scope: "ip", limit: 8, windowSeconds: 15 * 60, captchaAfter: 3 },
      { scope: "device", limit: 5, windowSeconds: 15 * 60, captchaAfter: 2 },
    ],
  },
  paymentCreate: {
    name: "paymentCreate",
    rules: [
      { scope: "ip", limit: 12, windowSeconds: 10 * 60, captchaAfter: 5 },
      { scope: "device", limit: 8, windowSeconds: 10 * 60, captchaAfter: 4 },
    ],
  },
  paymentCapture: {
    name: "paymentCapture",
    rules: [
      { scope: "ip", limit: 20, windowSeconds: 10 * 60 },
      { scope: "device", limit: 12, windowSeconds: 10 * 60 },
    ],
  },
  depositEvent: {
    name: "depositEvent",
    rules: [
      { scope: "ip", limit: 20, windowSeconds: 10 * 60 },
      { scope: "device", limit: 10, windowSeconds: 10 * 60 },
    ],
  },
  webhook: {
    name: "webhook",
    rules: [{ scope: "ip", limit: 300, windowSeconds: 60 }],
  },
  portalLogin: {
    name: "portalLogin",
    rules: [
      { scope: "ip", limit: 10, windowSeconds: 5 * 60 },
      { scope: "device", limit: 5, windowSeconds: 5 * 60 },
    ],
  },
  portalRead: {
    name: "portalRead",
    rules: [
      { scope: "ip", limit: 60, windowSeconds: 60 },
      { scope: "device", limit: 40, windowSeconds: 60 },
    ],
  },
  portalWrite: {
    name: "portalWrite",
    rules: [
      { scope: "ip", limit: 12, windowSeconds: 10 * 60 },
      { scope: "device", limit: 8, windowSeconds: 10 * 60 },
    ],
  },
  // IP-scoped only: this route must never touch a device identifier (see
  // siteMetrics.ts), and every real pageview fires one call, so the ceiling
  // is far higher than publicRead. Abuse here just inflates a harmless
  // counter, not a protected resource, so there is no captchaAfter step.
  metricsIngest: {
    name: "metricsIngest",
    rules: [{ scope: "ip", limit: 600, windowSeconds: 60 }],
  },
};

export class AbuseGuard {
  private readonly store: InMemoryRateLimitStore;
  private readonly now: () => number;
  private readonly secrets?: BookingSecretProvider;
  private resolvedSecretKey?: string;

  constructor(
    private readonly config: AbuseProtectionConfig,
    now: () => number = Date.now,
    secrets?: BookingSecretProvider
  ) {
    this.now = now;
    this.store = new InMemoryRateLimitStore(config.maxTrackedBuckets, now);
    this.secrets = secrets;
  }

  /**
   * Returns the CAPTCHA verification secret, preferring an explicitly configured
   * value and otherwise reading it from the combined Secrets Manager entry. The
   * secret provider caches its own fetches, so this only memoises the lookup.
   */
  private async resolveCaptchaSecretKey(): Promise<string | undefined> {
    if (this.config.captchaVerifier?.secretKey) {
      return this.config.captchaVerifier.secretKey;
    }
    if (this.resolvedSecretKey) {
      return this.resolvedSecretKey;
    }
    if (!this.secrets) {
      return undefined;
    }

    try {
      const { captchaSecretKey } = await this.secrets.getSecrets();
      this.resolvedSecretKey = captchaSecretKey;
      return captchaSecretKey;
    } catch {
      // A secrets outage must not turn a CAPTCHA challenge into a 500 — fail closed.
      return undefined;
    }
  }

  async assertAllowed(request: RouteRequest, policyName: AbuseProtectionPolicyName | undefined): Promise<void> {
    if (!this.config.enabled || !policyName) {
      return;
    }

    const policy = DEFAULT_POLICIES[policyName];
    const nowMs = this.now();
    const results = policy.rules.map((rule) => this.consumeRule(policy, rule, request, nowMs));

    applyRateLimitHeaders(request.responseHeaders, policy, results, nowMs);

    const exceeded = results.find(({ rule, count }) => count > rule.limit);
    if (exceeded) {
      const retryAfterSeconds = secondsUntil(exceeded.resetAtMs, nowMs);
      request.responseHeaders["Retry-After"] = String(retryAfterSeconds);

      throw new ApiError(429, "rate_limited", "Too many requests. Please try again later.", {
        retryable: true,
      });
    }

    const captchaRequired = results.find(
      ({ rule, challengeCount }) =>
        this.config.captchaChallengesEnabled &&
        typeof rule.captchaAfter === "number" &&
        challengeCount > rule.captchaAfter
    );
    if (!captchaRequired) {
      return;
    }

    // If the client supplied a token, attempt to verify it against the provider.
    // A verified token allows the request through (CAPTCHA bypass path).
    // Any verification error (network, timeout, parse) is treated as a failed check
    // so the safe default (403) is preserved and no exception leaks to the caller.
    const inboundToken = getHeader(request.headers, "x-captcha-token");
    if (inboundToken && this.config.captchaVerifier) {
      let valid = false;
      try {
        const secretKey = await this.resolveCaptchaSecretKey();
        if (!secretKey) {
          request.observability?.logger.warn("captcha_verify_secret_unavailable", {
            provider: this.config.captchaVerifier.provider,
          });
        }
        const check = await checkCaptchaToken(
          inboundToken,
          this.config.captchaVerifier,
          request.clientIp ?? undefined,
          secretKey
        );
        const minScore = SCORE_ENFORCED_POLICIES.has(policy.name)
          ? this.config.captchaVerifier.minScore ?? DEFAULT_CAPTCHA_MIN_SCORE
          : 0;
        // A token with no score (hCaptcha) is judged on validity alone.
        const scoreTooLow = check.score !== undefined && check.score < minScore;
        valid = check.valid && !scoreTooLow;
        // Logged every time, so the threshold can be tuned on real guests' scores.
        request.observability?.logger[check.valid && scoreTooLow ? "warn" : "info"]("captcha_checked", {
          policy: policy.name,
          provider: this.config.captchaVerifier.provider,
          providerAccepted: check.valid,
          score: check.score,
          minScore,
          accepted: valid,
        });
      } catch (err) {
        // verifyCaptchaToken already swallows most errors internally; this is a
        // last-resort guard. Log and fall through to the 403 below.
        request.observability?.logger.warn("captcha_verify_unexpected_error", { error: err });
      }
      if (valid) {
        // Token verified — allow the request through without setting challenge headers.
        return;
      }
      // Invalid or unverifiable token: fall through to the 403 so the client retries.
    }

    request.responseHeaders["X-Captcha-Required"] = "true";
    request.responseHeaders["X-Captcha-Policy"] = policy.name;
    request.responseHeaders["X-Captcha-Window-Seconds"] = String(captchaRequired.rule.windowSeconds);

    throw new ApiError(403, "captcha_required", "Please complete the CAPTCHA challenge before continuing.", {
      fieldErrors: {
        captchaToken: ["captcha_required"],
      },
    });
  }

  /**
   * Call when a request that passed assertAllowed then failed with `errorCode`.
   * If that failure was harmless (FORGIVABLE_ERROR_CODES), the attempt stops
   * counting towards the CAPTCHA step. The hard limit still counts it, so
   * failing on purpose buys no extra requests.
   */
  forgive(request: RouteRequest, policyName: AbuseProtectionPolicyName | undefined, errorCode: string): void {
    if (!this.config.enabled || !policyName || !FORGIVABLE_ERROR_CODES[policyName]?.has(errorCode)) {
      return;
    }
    const policy = DEFAULT_POLICIES[policyName];
    const nowMs = this.now();
    for (const rule of policy.rules) {
      this.store.forgive(bucketKey(policy, rule, request), nowMs);
    }
  }

  private consumeRule(
    policy: AbusePolicy,
    rule: RateLimitRule,
    request: RouteRequest,
    nowMs: number
  ): RuleResult {
    const bucket = this.store.increment(bucketKey(policy, rule, request), rule.windowSeconds, nowMs);

    return {
      rule,
      count: bucket.count,
      challengeCount: bucket.count - bucket.forgiven,
      resetAtMs: bucket.resetAtMs,
    };
  }
}

function bucketKey(policy: AbusePolicy, rule: RateLimitRule, request: RouteRequest): string {
  const identity = rule.scope === "ip" ? getIpIdentity(request) : getDeviceIdentity(request);
  return `${policy.name}:${rule.scope}:${hashIdentity(identity)}:${rule.windowSeconds}`;
}

class InMemoryRateLimitStore {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly maxBuckets: number,
    private readonly now: () => number
  ) {}

  increment(key: string, windowSeconds: number, nowMs: number): Bucket {
    const existing = this.buckets.get(key);
    const windowMs = windowSeconds * 1000;

    if (!existing || existing.resetAtMs <= nowMs) {
      const bucket = { count: 1, forgiven: 0, resetAtMs: nowMs + windowMs };
      this.buckets.set(key, bucket);
      this.pruneIfNeeded();
      return bucket;
    }

    existing.count += 1;
    return existing;
  }

  forgive(key: string, nowMs: number): void {
    const bucket = this.buckets.get(key);
    if (bucket && bucket.resetAtMs > nowMs && bucket.forgiven < bucket.count) {
      bucket.forgiven += 1;
    }
  }

  private pruneIfNeeded(): void {
    if (this.buckets.size <= this.maxBuckets) {
      return;
    }

    const nowMs = this.now();
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAtMs <= nowMs) {
        this.buckets.delete(key);
      }
    }

    while (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value as string | undefined;
      if (!oldestKey) {
        return;
      }
      this.buckets.delete(oldestKey);
    }
  }
}

function getIpIdentity(request: RouteRequest): string {
  return request.clientIp ?? "missing-ip";
}

function getDeviceIdentity(request: RouteRequest): string {
  const explicitDeviceId = getHeader(request.headers, "x-kalawala-device-id") ?? getHeader(request.headers, "x-device-id");
  if (explicitDeviceId && /^[A-Za-z0-9._:-]{8,128}$/.test(explicitDeviceId)) {
    return `device:${explicitDeviceId}`;
  }

  const acceptLanguage = getHeader(request.headers, "accept-language") ?? "";
  return `fingerprint:${request.userAgent ?? "missing-user-agent"}:${acceptLanguage}`;
}

function hashIdentity(identity: string): string {
  return createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

function applyRateLimitHeaders(
  headers: HeadersMap,
  policy: AbusePolicy,
  results: RuleResult[],
  nowMs: number
): void {
  const tightest = results.reduce((current, candidate) => {
    const currentRemaining = current.rule.limit - current.count;
    const candidateRemaining = candidate.rule.limit - candidate.count;
    return candidateRemaining < currentRemaining ? candidate : current;
  });

  headers["X-RateLimit-Policy"] = policy.name;
  headers["X-RateLimit-Limit"] = String(tightest.rule.limit);
  headers["X-RateLimit-Remaining"] = String(Math.max(0, tightest.rule.limit - tightest.count));
  headers["X-RateLimit-Reset"] = String(Math.ceil(tightest.resetAtMs / 1000));

  const retryAfterSeconds = secondsUntil(tightest.resetAtMs, nowMs);
  headers["X-RateLimit-Reset-After"] = String(retryAfterSeconds);
}

function secondsUntil(resetAtMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
}
