/**
 * Jaco Vacation's guest and staff email copy.
 *
 * Jaco's site is in English and Spanish only. The booking API still accepts all
 * nine booking languages, so every other language gets the English copy
 * (decided 2026-12-12). Jaco takes cards through Tilopay, so the copy talks
 * about a card payment, never PayPal. The two "paypal…" labels are the shared
 * template's field names; Jaco's text for them is neutral.
 */

import type { EmailStrings } from "../types";

type LanguageStrings = EmailStrings["en"];

const en: LanguageStrings = {
  greeting: (name: string) => `Hi ${name},`,
  footer: "Jaco Vacation · Jacó, Costa Rica",
  reservationId: "Reservation ID",
  property: "Property",
  arrival: "Arrival",
  departure: "Departure",
  guests: "Guests",
  totalAmount: "Total",
  holdExpires: "Hold expires",
  paypalOrderId: "Payment reference",
  paypalCaptureId: "Transaction",
  confirmedAt: "Confirmed at",

  holdCreated: {
    subject: (id: string) => `Your hold is active: ${id}`,
    intro: "Your hold is active, so the dates are yours for now.",
    cta: "Complete your card payment before the hold expires and the booking is confirmed.",
    warning: "If the hold expires, the dates go back on sale and you will have to start a new search.",
  },
  paymentPending: {
    subject: (id: string) => `Complete your payment: ${id}`,
    intro: "Your dates are on hold. Complete the card payment and your booking is confirmed.",
    cta: "Return to the booking page to complete your card payment.",
    warning: "The hold expires if you do not complete the payment in time.",
  },
  confirmed: {
    subject: (id: string) => `Booking confirmed: ${id}`,
    intro: "Your booking is confirmed. We look forward to welcoming you to Jacó!",
    cta: "You can view your reservation with your reservation ID and the password you set at checkout.",
    note: "If you have any questions, please contact us at diana@jacovacation.com or via WhatsApp.",
  },
  cancelled: {
    subject: (id: string) => `Reservation cancelled: ${id}`,
    intro: "Your reservation hold has expired or been cancelled.",
    cta: "You are welcome to search for new dates on our website.",
    note: "If you believe this is an error, please contact us.",
  },
  depositHandoff: {
    subject: "Manual deposit instructions from Jaco Vacation",
    intro: "Thanks for your interest in booking with Jaco Vacation. Three steps complete your reservation by manual deposit.",
    step1: "Contact us via WhatsApp or email to confirm availability and receive bank transfer details.",
    step2: "Transfer the deposit amount and send us proof of payment.",
    step3: "Our team will confirm your booking directly in our system.",
    warning: "Your booking is NOT confirmed until our team verifies your deposit and confirms it manually.",
    contactLabel: "Contact us",
  },
  cancellationReason: "Reason",
  bankTransfer: "Bank transfer",
  sinpe: "SINPE Móvil",
  accountHolder: "Account holder",
  colones: "Colones account",
  dolares: "Dólares account",
  depositInstructions: {
    subject: (id: string) => `Complete your bank transfer: ${id}`,
    intro:
      "We are holding your dates while you complete the transfer. Send the amount below by bank transfer or SINPE Móvil, then upload your receipt so our team can verify it.",
    warning:
      "Your dates are held only until the time shown above. If we have not confirmed the transfer by then, the hold is released and the property goes back on sale.",
    uploadCta: "Upload your receipt",
    note: "Once our team confirms the payment we will email you the confirmation and your portal access.",
  },
  depositReminder: {
    subject: (id: string) => `Reminder: send your deposit receipt for ${id}`,
    intro:
      "Your dates are still on hold, but we have not received your transfer receipt yet. If you have already paid, upload the receipt or send it to us on WhatsApp and we will confirm your booking.",
    whatsappCta: "Send the receipt on WhatsApp",
  },
  depositConfirmed: {
    subject: (id: string) => `Booking confirmed: ${id}`,
    intro: "We have verified your deposit and your booking is confirmed. We look forward to welcoming you!",
    portalCta:
      "You can now manage your booking online using your reservation ID and the password you chose during checkout.",
    note: "If anything about your stay changes, contact us and we will help.",
  },
  depositRejected: {
    subject: (id: string) => `We could not confirm your deposit: ${id}`,
    intro: "We were unable to confirm your bank transfer or SINPE Móvil payment, so we released your held dates.",
    cta: "If you already sent the transfer, please contact us with your receipt so we can look into it.",
    note: "You are welcome to search for new dates or start a new booking on our website.",
  },
  staffDepositReview: {
    subject: (id: string) => `[ACTION] Deposit booking awaiting confirmation: ${id}`,
    intro:
      "A guest booked by bank transfer / SINPE. The dates are held in Smoobu on the blocked channel until you confirm or reject.",
    action: "Confirm once the money has landed. Rejecting releases the hold and frees the dates immediately.",
    receiptLabel: "Uploaded receipt",
    noReceipt: "No receipt uploaded yet.",
    guestContact: "Guest contact",
    confirmLabel: "Review and confirm",
    rejectLabel: "Reject and release the dates",
  },
  guestCancelled: {
    subject: (id: string) => `Your booking is cancelled: ${id}`,
    intro: "We cancelled your booking as you asked. The dates are back on sale and we will not charge you again.",
    refundPending:
      "Our team issues refunds by hand, back to the card you paid with. It can take a few business days to appear.",
    noRefund: "This booking was cancelled within 24 hours of check-in, so no refund applies.",
    note: "If you did not request this cancellation, please contact us straight away.",
  },
  staffCancelled: {
    subject: (id: string) => `[ACTION] Guest cancelled ${id}: refund required`,
    intro:
      "A guest cancelled their booking through the guest portal. The Smoobu reservation has already been cancelled and the dates released.",
    action: "Issue the refund in Tilopay for the transaction below. The payment is flagged as refund_flagged until you do.",
    noRefundAction: "No refund is due. The guest cancelled inside the 24-hour window.",
    guestContact: "Guest contact",
  },
  staffHelpRequest: {
    subject: (id: string) => `Help request: ${id}`,
    intro: "A guest sent a message through their booking portal.",
    typeLabel: "Type",
    messageLabel: "Message",
    guestContact: "Guest contact",
  },
  staffCancellationRequest: {
    subject: (id: string) => `[ACTION] Cancellation request: ${id}`,
    intro:
      "A guest asked to cancel their confirmed booking through the portal. This is a request, not a self-service cancellation: the booking is still active and Smoobu has not been touched.",
    reasonLabel: "Reason",
    messageLabel: "Message",
    guestContact: "Guest contact",
    action: "Follow up with the guest and process the cancellation by hand if appropriate.",
  },
};

const es: LanguageStrings = {
  greeting: (name: string) => `Hola ${name},`,
  footer: "Jaco Vacation · Jacó, Costa Rica",
  reservationId: "ID de reserva",
  property: "Propiedad",
  arrival: "Llegada",
  departure: "Salida",
  guests: "Huéspedes",
  totalAmount: "Total",
  holdExpires: "La reserva expira",
  paypalOrderId: "Referencia de pago",
  paypalCaptureId: "Transacción",
  confirmedAt: "Confirmado el",

  holdCreated: {
    subject: (id: string) => `Tu reserva está activa: ${id}`,
    intro: "Tu reserva provisional está activa, así que las fechas son tuyas por ahora.",
    cta: "Completa el pago con tarjeta antes de que expire la reserva y tu estadía queda confirmada.",
    warning: "Si la reserva expira, las fechas vuelven a estar disponibles y tendrás que empezar una nueva búsqueda.",
  },
  paymentPending: {
    subject: (id: string) => `Completa tu pago: ${id}`,
    intro: "Tus fechas están reservadas. Completa el pago con tarjeta y tu reserva queda confirmada.",
    cta: "Regresa a la página de reserva para completar el pago con tarjeta.",
    warning: "La reserva expira si no completas el pago a tiempo.",
  },
  confirmed: {
    subject: (id: string) => `Reserva confirmada: ${id}`,
    intro: "¡Tu reserva está confirmada! Esperamos darte la bienvenida en Jacó.",
    cta: "Puedes ver tu reserva con tu ID de reserva y la contraseña que creaste al reservar.",
    note: "Si tienes alguna pregunta, contáctanos en diana@jacovacation.com o por WhatsApp.",
  },
  cancelled: {
    subject: (id: string) => `Reserva cancelada: ${id}`,
    intro: "Tu reserva provisional ha expirado o ha sido cancelada.",
    cta: "Puedes buscar nuevas fechas en nuestro sitio web.",
    note: "Si crees que esto es un error, por favor contáctanos.",
  },
  depositHandoff: {
    subject: "Instrucciones de depósito manual de Jaco Vacation",
    intro: "Gracias por tu interés en reservar con Jaco Vacation. Tres pasos completan tu reserva por depósito manual.",
    step1: "Contáctanos por WhatsApp o correo electrónico para confirmar disponibilidad y recibir los datos bancarios.",
    step2: "Realiza la transferencia del depósito y envíanos el comprobante de pago.",
    step3: "Nuestro equipo confirmará tu reserva directamente en nuestro sistema.",
    warning: "Tu reserva NO está confirmada hasta que nuestro equipo verifique tu depósito y lo confirme manualmente.",
    contactLabel: "Contáctanos",
  },
  cancellationReason: "Motivo",
  bankTransfer: "Transferencia bancaria",
  sinpe: "SINPE Móvil",
  accountHolder: "Titular de la cuenta",
  colones: "Cuenta en colones",
  dolares: "Cuenta en dólares",
  depositInstructions: {
    subject: (id: string) => `Completa tu transferencia: ${id}`,
    intro:
      "Estamos reservando tus fechas mientras completas la transferencia. Envía el monto indicado por transferencia bancaria o SINPE Móvil y luego sube tu comprobante para que nuestro equipo lo verifique.",
    warning:
      "Tus fechas quedan reservadas solo hasta la hora indicada arriba. Si no confirmamos la transferencia antes, la reserva se libera y la propiedad vuelve a estar disponible.",
    uploadCta: "Sube tu comprobante",
    note: "Cuando nuestro equipo confirme el pago te enviaremos la confirmación y el acceso a tu portal.",
  },
  depositReminder: {
    subject: (id: string) => `Recordatorio: envía el comprobante de tu depósito para ${id}`,
    intro:
      "Tus fechas siguen reservadas, pero aún no hemos recibido el comprobante de tu transferencia. Si ya pagaste, sube el comprobante o envíanoslo por WhatsApp y confirmaremos tu reserva.",
    whatsappCta: "Enviar el comprobante por WhatsApp",
  },
  depositConfirmed: {
    subject: (id: string) => `Reserva confirmada: ${id}`,
    intro: "Hemos verificado tu depósito y tu reserva está confirmada. ¡Te esperamos!",
    portalCta:
      "Ya puedes gestionar tu reserva en línea con tu ID de reserva y la contraseña que elegiste durante el proceso de pago.",
    note: "Si algo cambia en tu estadía, contáctanos y te ayudamos.",
  },
  depositRejected: {
    subject: (id: string) => `No pudimos confirmar tu depósito: ${id}`,
    intro: "No pudimos confirmar tu transferencia bancaria o pago por SINPE Móvil, así que liberamos las fechas reservadas.",
    cta: "Si ya realizaste la transferencia, contáctanos con tu comprobante para que podamos revisarlo.",
    note: "Puedes buscar nuevas fechas o iniciar una nueva reserva en nuestro sitio web.",
  },
  staffDepositReview: {
    subject: (id: string) => `[ACCIÓN] Reserva por depósito pendiente de confirmar: ${id}`,
    intro:
      "Un huésped reservó por transferencia / SINPE. Las fechas están bloqueadas en Smoobu en el canal Blocked hasta que confirmes o rechaces.",
    action: "Confirma cuando el dinero haya ingresado. Rechazar libera la reserva y las fechas de inmediato.",
    receiptLabel: "Comprobante subido",
    noReceipt: "Aún no se ha subido comprobante.",
    guestContact: "Contacto del huésped",
    confirmLabel: "Revisar y confirmar",
    rejectLabel: "Rechazar y liberar las fechas",
  },
  guestCancelled: {
    subject: (id: string) => `Cancelamos tu reserva: ${id}`,
    intro: "Cancelamos tu reserva como lo pediste. Las fechas quedaron liberadas y no te volveremos a cobrar.",
    refundPending:
      "Nuestro equipo procesa los reembolsos a mano y lo devolverá a la tarjeta con la que pagaste. Puede tardar algunos días hábiles en reflejarse.",
    noRefund: "Esta reserva se canceló dentro de las 24 horas previas al check-in, así que no corresponde reembolso.",
    note: "Si no solicitaste esta cancelación, contáctanos de inmediato.",
  },
  staffCancelled: {
    subject: (id: string) => `[ACCIÓN] Huésped canceló ${id}: reembolso requerido`,
    intro:
      "Un huésped canceló su reserva desde el portal. La reserva en Smoobu ya fue cancelada y las fechas quedaron liberadas.",
    action: "Emite el reembolso en Tilopay para la transacción indicada abajo. El pago queda marcado como refund_flagged hasta que lo hagas.",
    noRefundAction: "No corresponde reembolso. El huésped canceló dentro de la ventana de 24 horas.",
    guestContact: "Contacto del huésped",
  },
  staffHelpRequest: {
    subject: (id: string) => `Solicitud de ayuda: ${id}`,
    intro: "Un huésped envió un mensaje desde el portal de su reserva.",
    typeLabel: "Tipo",
    messageLabel: "Mensaje",
    guestContact: "Contacto del huésped",
  },
  staffCancellationRequest: {
    subject: (id: string) => `[ACCIÓN] Solicitud de cancelación: ${id}`,
    intro:
      "Un huésped solicitó cancelar su reserva confirmada desde el portal. Esto es una solicitud, no una cancelación automática: la reserva sigue activa y no se ha tocado Smoobu.",
    reasonLabel: "Motivo",
    messageLabel: "Mensaje",
    guestContact: "Contacto del huésped",
    action: "Da seguimiento al huésped y procesa la cancelación manualmente si corresponde.",
  },
};

export const jacoEmailStrings: EmailStrings = {
  en,
  es,
  de: en,
  fr: en,
  it: en,
  pt: en,
  he: en,
  hi: en,
  nl: en,
};
