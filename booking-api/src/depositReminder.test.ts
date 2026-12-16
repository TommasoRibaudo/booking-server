import { InMemoryBookingSessionRepository } from "./bookingSessions";
import { InMemoryHoldRepository } from "./holds";
import { depositReminderWhatsappUrl, processDepositReminders, DepositReminderDependencies } from "./depositReminder";
import { renderDepositReminderEmail } from "./emailTemplates";
import { ObservabilityLogger } from "./types";

const sendDepositReminder = jest.fn().mockResolvedValue(undefined);
jest.mock("./email", () => ({
  createEmailClient: () => ({ sendDepositReminder }),
}));

const HOUR = 60 * 60 * 1000;

function logger(): ObservabilityLogger {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

async function seedDepositHold(options: { paymentMethod?: "manual_deposit" | "paypal"; receipt?: boolean } = {}) {
  const holds = new InMemoryHoldRepository();
  const sessions = new InMemoryBookingSessionRepository();
  const createdMs = Date.now();
  const expiresAt = new Date(createdMs + 36 * HOUR).toISOString();
  const session = await sessions.createQuotedSession({
    arrivalDate: "2099-05-01",
    departureDate: "2099-05-05",
    guests: 2,
    language: "es",
    quotedProperties: [
      { propertyId: "areka", currency: "USD", totalAmountCents: 40000, nightlyAverageCents: 10000, nights: 4, includesTaxes: false, rateSource: "smoobu" },
    ],
  });
  const hold = await holds.createCreatingHold({
    bookingSessionId: session.id,
    propertyId: "areka",
    arrivalDate: "2099-05-01",
    departureDate: "2099-05-05",
    expiresAt,
    smoobuChannelId: 11,
    smoobuCreatePayloadHash: "hash",
  });
  await holds.activateHold({ holdId: hold.id, smoobuReservationId: 1 });
  await sessions.markHoldCreating({
    bookingSessionId: session.id,
    propertyId: "areka",
    paymentMethod: options.paymentMethod ?? "manual_deposit",
    ratePlan: "flexible",
    price: session.quotedProperties[0],
    guest: { firstName: "Ana", lastName: "Mora", email: "ana@example.com" },
    portalPasswordHash: "hash",
    expiresAt,
  });
  await sessions.markHoldActive({ bookingSessionId: session.id, expiresAt });
  if (options.receipt) {
    await sessions.setDepositReceiptS3Key({ bookingSessionId: session.id, s3Key: "receipts/x.jpg" });
  }

  const deps = (hoursIn: number): DepositReminderDependencies => ({
    holds,
    bookingSessions: sessions,
    logger: logger(),
    emailConfig: { fromAddress: "reservas@example.com" } as DepositReminderDependencies["emailConfig"],
    portalSessionSecret: "x".repeat(48),
    now: () => new Date(createdMs + hoursIn * HOUR).toISOString(),
  });
  return { session, deps };
}

beforeEach(() => sendDepositReminder.mockClear());

describe("processDepositReminders", () => {
  it("waits until two thirds of the hold has passed", async () => {
    const { deps } = await seedDepositHold();
    expect((await processDepositReminders(deps(20))).sent).toBe(0);
    expect(sendDepositReminder).not.toHaveBeenCalled();
  });

  it("sends once, with the upload link and a prefilled WhatsApp link", async () => {
    const { session, deps } = await seedDepositHold();

    expect((await processDepositReminders(deps(25))).sent).toBe(1);
    expect((await processDepositReminders(deps(30))).sent).toBe(0);

    expect(sendDepositReminder).toHaveBeenCalledTimes(1);
    const [, , options] = sendDepositReminder.mock.calls[0];
    expect(options.depositUploadUrl).toMatch(
      new RegExp(`^https://www\\.reservaskalawala\\.com/es/book\\?bookingSessionId=${session.id}&depositAccessToken=`)
    );
    expect(options.whatsappUrl).toContain("https://wa.me/50684632276?text=");
    expect(decodeURIComponent(options.whatsappUrl)).toContain(session.reservationPublicId);
    expect(options.bankInfo).toBeDefined();
  });

  it("skips PayPal holds and deposits whose receipt is already in", async () => {
    expect((await processDepositReminders((await seedDepositHold({ paymentMethod: "paypal" })).deps(25))).sent).toBe(0);
    expect((await processDepositReminders((await seedDepositHold({ receipt: true })).deps(25))).sent).toBe(0);
  });

  it("leaves the last 15 minutes alone", async () => {
    const { deps } = await seedDepositHold();
    expect((await processDepositReminders(deps(35.9))).sent).toBe(0);
  });
});

describe("renderDepositReminderEmail", () => {
  it("renders in the guest's language with both links", () => {
    const { subject, html, text } = renderDepositReminderEmail({
      language: "es",
      reservationPublicId: "KWL-TEST1234",
      propertyName: "Casa Areka",
      arrivalDate: "2099-05-01",
      departureDate: "2099-05-05",
      guests: 2,
      guestFirstName: "Ana",
      depositUploadUrl: "https://www.reservaskalawala.com/es/book?x=1",
      whatsappUrl: "https://wa.me/50684632276?text=hola",
    } as Parameters<typeof renderDepositReminderEmail>[0]);

    expect(subject).toBe("Recordatorio: envía el comprobante de tu depósito para KWL-TEST1234");
    expect(html).toContain("Sube tu comprobante");
    expect(html).toContain("Enviar el comprobante por WhatsApp");
    expect(text).toContain("https://wa.me/50684632276?text=hola");
  });

  it("builds a WhatsApp link only when the client has one", () => {
    expect(depositReminderWhatsappUrl(undefined, "KWL-1", "en")).toBeUndefined();
    expect(depositReminderWhatsappUrl("https://wa.me/1", "KWL-1", "en")).toBe(
      `https://wa.me/1?text=${encodeURIComponent("Hi, here is the deposit receipt for reservation KWL-1.")}`
    );
  });
});
