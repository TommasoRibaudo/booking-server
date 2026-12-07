/**
 * What makes one business ("client") different from another on the shared
 * booking server. Everything Kalawala used to hard-code lives in a value of
 * this type: see clients/kalawala/index.ts.
 *
 * Settings that come from the environment or Secrets Manager (Smoobu and
 * PayPal credentials, SES sender, allowed origins, hold TTLs) are not here.
 * They stay in BookingApiConfig, which is per client already.
 */

import type { BookingLanguage } from "../bookingSessions";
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

export interface ClientConfig {
  /** Stable slug, also the `clients.id` primary key: "kalawala", "jaco". */
  id: string;
  name: string;
  brand: ClientBrand;

  properties: readonly BookingProperty[];
  propertiesById: ReadonlyMap<string, BookingProperty>;
  propertiesBySmoobuId: ReadonlyMap<number, BookingProperty>;

  /** Paths on the client's own website, relative to its origin. */
  links: {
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

  cancellation: {
    /** Local check-in hour; arrival dates have no time, so this sets the cutoff instant. */
    checkInHourLocal: number;
    /** Hours to add to local time to get UTC (Costa Rica: 6, no DST). */
    utcOffsetHours: number;
    /** Guests can self-cancel until this many hours before check-in. */
    cutoffHours: number;
  };
}
