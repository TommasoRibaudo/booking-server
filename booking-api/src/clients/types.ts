/**
 * What makes one business ("client") different from another on the shared
 * booking server. Everything Kalawala used to hard-code lives in a value of
 * this type: see clients/kalawala/index.ts.
 *
 * Kalawala's environment-specific settings (Smoobu and PayPal credentials, SES
 * sender, allowed origins, hold TTLs) still come from its Lambda environment and
 * its Secrets Manager entry, so its Terraform is untouched. Every other client
 * declares them in `settings`, and configForClient (clientConfig.ts) builds that
 * client's BookingApiConfig from them.
 */

import type { BookingLanguage } from "../bookingSessions";
import type { CaptchaProvider } from "../types";
import type { SmoobuHoldChannelId } from "../holds";
import type { BookingProperty } from "../propertyCatalog";
import type { kalawalaEmailStrings } from "./kalawala/emailStrings";

/** Turns the literal types of an `as const` table back into plain strings. */
type Widen<T> = T extends string
  ? string
  : T extends (...args: infer A) => infer R
    ? (...args: A) => Widen<R>
    : { readonly [K in keyof T]: Widen<T[K]> };

/** Email copy for every booking language. Each client supplies the same shape as Kalawala's. */
export type EmailStrings = Widen<typeof kalawalaEmailStrings>;

/** The card-payment provider a client uses. Transfer/SINPE deposits are separate and open to every client. */
export type PaymentProvider = "paypal" | "tilopay";

export interface BankAccount {
  accountHolder: string;
  colonesIban: string;
  dolaresIban: string;
}

export interface DepositBankInfo {
  sinpePhone: string;
  sinpeName: string;
  bankAccount: BankAccount;
}

export interface ContactMethod {
  type: "whatsapp" | "email";
  label: string;
  url: string;
}

export interface ClientBrand {
  /** Shown in email and staff-page headers, e.g. "Kalawala". */
  name: string;
  /** Header background. */
  primaryColor: string;
  /** Links, call-to-action text and buttons. */
  accentColor: string;
  /** CSS font-family for emails. */
  emailFontFamily: string;
}

/**
 * The envelope of the HMAC tokens a client issues. Each client also signs with
 * its own portalSessionSecret, so this is a second, visible line of separation:
 * verification compares the header verbatim, so one client's token is rejected
 * by another before any signature work.
 */
export interface ClientTokenScheme {
  /** `typ` of portal session tokens. */
  portalType: string;
  /** `typ` of deposit access and staff confirm/reject tokens. */
  signedType: string;
  /** Derives the signed-token key from portalSessionSecret. */
  signedKeyLabel: string;
}

/** Where a non-default client's environment-specific settings come from. */
export interface ClientRuntimeSettings {
  /** Browser origins allowed to call this client's routes. */
  allowedOrigins: readonly string[];
  /** Fallback origin for guest-facing links when a request has no Origin header. */
  bookingPageBaseUrl?: string;
  smoobu: {
    customerId: number;
    holdChannelId: SmoobuHoldChannelId;
  };
  /**
   * Hold lifetimes. Each one left unset uses the server's value
   * (PAYPAL_HOLD_TTL_MINUTES, DEPOSIT_HOLD_TTL_HOURS).
   */
  holds?: {
    /** Minutes a card-payment hold waits for the guest to pay. */
    cardHoldTtlMinutes?: number;
    /** Hours a bank-deposit hold waits for the transfer. */
    depositHoldTtlHours?: number;
  };
  /**
   * The CAPTCHA service the client's site mints tokens with (X-Captcha-Token).
   * Unset uses the server's CAPTCHA_PROVIDER. The secret key always comes from
   * the client's own secret entry.
   */
  captchaProvider?: CaptchaProvider;
  /**
   * For a client on Tilopay. Tilopay has one host for test and production; the
   * mode is a switch on the merchant account. `environment` is the mode this
   * server expects, and a payment Tilopay reports in the other mode never
   * confirms a booking, so a test payment can't confirm a real stay and the
   * other way round.
   */
  tilopay?: {
    environment: "test" | "production";
    /** Overrides Tilopay's API base URL (local mocks). */
    baseUrl?: string;
  };
  /** Overrides the PayPal API base URL (e.g. sandbox while the client is being tested). */
  paypalBaseUrl?: string;
  email: {
    fromAddress: string;
    /** Unset means staff notifications are skipped, never sent to another client's staff. */
    staffNotificationEmail?: string;
    contactEmail?: string;
    contactWhatsAppUrl?: string;
  };
}

export interface ClientConfig {
  /** Stable slug, also the `clients.id` primary key: "kalawala", "jaco". */
  id: string;
  name: string;
  brand: ClientBrand;

  /**
   * The client's built-in list of homes. The server reads its homes from the
   * `properties` table (propertyCatalogStore.ts); this list is the fallback when
   * there is no database (tests, local runs) or the first read fails, and the
   * source the table's rows are checked against. Read homes through
   * `catalogFor(config)`, never from here.
   */
  properties: readonly BookingProperty[];

  /** Paths on the client's own website, relative to its origin. */
  links: {
    /**
     * The client's public website, for guest links built where no request
     * Origin exists (scheduled workers). BOOKING_PAGE_BASE_URL wins when set.
     */
    siteOrigin?: string;
    bookPath(language: BookingLanguage): string;
    listingPath(slug: string, language: BookingLanguage): string;
  };

  email: {
    strings: EmailStrings;
    /** Used when EmailConfig has no contact address or WhatsApp link. */
    defaultContactEmail: string;
    defaultContactWhatsAppUrl: string;
    /** Last-resort contact address inside the deposit handoff template. */
    templateFallbackContactEmail: string;
  };

  paypal: {
    brandName: string;
    orderDescription(input: {
      propertyName: string;
      arrivalDate: string;
      departureDate: string;
      nights: number;
      language: BookingLanguage;
    }): string;
  };

  /** Text written into Smoobu reservation notices, so staff can see where a booking came from. */
  smoobuNotices: {
    paypalHoldPrefix: string;
    depositHoldPrefix: string;
    depositConfirmed(input: { confirmedAt: string; reservationPublicId: string }): string;
    watchdogHold(input: { propertyName: string; arrivalDate: string; departureDate: string; holdId: string }): string;
  };

  deposit: {
    contactMethods: readonly ContactMethod[];
    bankInfoFor(property: BookingProperty | undefined): DepositBankInfo;
  };

  /**
   * Who takes this client's card payments. Unset means PayPal, as for every
   * client before Tilopay; read it through paymentProviderFor (clients/index.ts).
   *
   * `cardEnabled: false` turns card payments off while keeping the provider:
   * guests can book by bank deposit only, and no card hold or order can start.
   * Payments already started still finish (webhooks and reconciliation stay
   * on). Unset means on. Read it through cardPaymentProviderFor.
   */
  payments?: { provider: PaymentProvider; cardEnabled?: boolean };

  /** Prefix of the reservation id guests see: "KWL" gives KWL-7H3K9QPA. */
  reservationPrefix: string;

  tokens: ClientTokenScheme;

  /**
   * Required for every client except the default one. Kalawala's come from its
   * Lambda environment, exactly as before multi-client support.
   */
  settings?: ClientRuntimeSettings;

  cancellation: {
    /** Local check-in hour; arrival dates have no time, so this sets the cutoff instant. */
    checkInHourLocal: number;
    /** Hours to add to local time to get UTC (Costa Rica: 6, no DST). */
    utcOffsetHours: number;
    /** Guests can self-cancel until this many hours before check-in. */
    cutoffHours: number;
  };
}
