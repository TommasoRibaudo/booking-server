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

/** The Tilopay mode a client expects; see ClientRuntimeSettings.tilopay. */
export type TilopayEnvironment = "test" | "production";

/** Address sent to Tilopay in place of the guest's; see ClientConfig.payments. */
export interface TilopayBillingAddress {
  address: string;
  address2: string;
  city: string;
  /** ISO 3166-2, e.g. "CR-L". */
  state: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
}

/** One card provider a client offers, and whether it takes new payments now. */
export interface CardProviderSwitch {
  provider: PaymentProvider;
  /** False stops new payments through this provider; payments under way still finish. Unset means on. */
  cardEnabled?: boolean;
}

/**
 * Email copy that replaces part of `email.strings` for bookings paid through a
 * provider other than the one the copy was written for (Kalawala's copy names
 * PayPal; its Tilopay bookings get these lines instead). Anything left out
 * keeps the client's normal copy.
 */
export interface ProviderEmailStrings {
  paypalOrderId?: string;
  paypalCaptureId?: string;
  holdCreated?: { cta?: string };
  paymentPending?: { intro?: string; cta?: string };
  guestCancelled?: { refundPending?: string };
  staffCancelled?: { action?: string };
}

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
    environment: TilopayEnvironment;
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
    /**
     * Per provider and language, lines that replace `strings` for a booking
     * paid through that provider (see ProviderEmailStrings).
     */
    providerStrings?: Partial<Record<PaymentProvider, Partial<Record<BookingLanguage, ProviderEmailStrings>>>>;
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
    /** For a client that also takes Tilopay: the notice of a Tilopay card hold. Unset uses paypalHoldPrefix. */
    tilopayHoldPrefix?: string;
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
   * on). Unset means on. Read it through cardPaymentProvidersFor.
   *
   * `alsoAccept` lists further card providers the guest can pick instead of
   * `provider`, each with its own switch (Kalawala: Tilopay beside PayPal).
   * Every provider listed keeps its confirm, webhook and reconciliation for as
   * long as it is listed. Read the whole set through paymentProvidersFor.
   *
   * `tilopayEnvironment` is the Tilopay mode for a client without `settings`
   * (Kalawala); a client with settings uses `settings.tilopay.environment`.
   * Unset means "production".
   *
   * `tilopayInstallments` offers paying in instalments (BAC Credomatic
   * Minicuotas) as its own choice on the site. Tilopay's API has no field for
   * it: Tilopay switches instalments on in the merchant's account, and the
   * guest picks the term on Tilopay's page with a BAC credit card. So it needs
   * Tilopay taking cards (read it through tilopayInstallmentsFor) and the
   * account set up first. Unset means off.
   *
   * `tilopayBillingAddress` is the business's own address, sent as the billing
   * address because the booking never asks the guest for theirs. With a full
   * address Tilopay shows only the card fields; without one it makes the guest
   * type name, phone and address again. A foreign bank that checks the address
   * may decline more often. Unset sends "N/A" and the guest's country.
   */
  payments?: {
    provider: PaymentProvider;
    cardEnabled?: boolean;
    alsoAccept?: readonly CardProviderSwitch[];
    tilopayEnvironment?: TilopayEnvironment;
    tilopayInstallments?: { enabled: boolean };
    tilopayBillingAddress?: TilopayBillingAddress;
  };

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
