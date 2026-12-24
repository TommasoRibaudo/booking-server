/**
 * Kalawala's email lines for bookings paid by card through Tilopay.
 *
 * Kalawala's main copy (emailStrings.ts) was written for PayPal and names it.
 * A guest who picked Tilopay gets these lines in its place; everything else in
 * the email is the main copy. PayPal bookings are untouched, so the golden
 * snapshots in kalawalaGolden.test.ts don't move.
 */

import type { BookingLanguage } from "../../bookingSessions";
import type { ProviderEmailStrings } from "../types";

export const kalawalaTilopayEmailStrings: Record<BookingLanguage, ProviderEmailStrings> = {
  en: {
    paypalOrderId: "Payment reference",
    paypalCaptureId: "Card transaction",
    holdCreated: {
      cta: "Complete your card payment before the hold expires and the booking is confirmed.",
    },
    paymentPending: {
      intro: "Your dates are on hold. Complete the card payment and your booking is confirmed.",
      cta: "Return to the booking page to complete your card payment.",
    },
    guestCancelled: {
      refundPending:
        "Our team issues refunds by hand, back to the card you paid with. It can take a few business days to appear.",
    },
    staffCancelled: {
      action: "Issue the refund in the Tilopay panel for the transaction below. The payment is flagged as refund_flagged until you do.",
    },
  },
  es: {
    paypalOrderId: "Referencia de pago",
    paypalCaptureId: "Transacción con tarjeta",
    holdCreated: {
      cta: "Completa el pago con tarjeta antes de que expire la reserva y tu estadía queda confirmada.",
    },
    paymentPending: {
      intro: "Tus fechas están reservadas. Completa el pago con tarjeta y tu reserva queda confirmada.",
      cta: "Regresa a la página de reserva para completar tu pago con tarjeta.",
    },
    guestCancelled: {
      refundPending:
        "Nuestro equipo procesa los reembolsos a mano y lo devolverá a la tarjeta con la que pagaste. Puede tardar algunos días hábiles en reflejarse.",
    },
    staffCancelled: {
      action: "Emite el reembolso en el panel de Tilopay para la transacción indicada abajo. El pago queda marcado como refund_flagged hasta que lo hagas.",
    },
  },
  de: {
    paypalOrderId: "Zahlungsreferenz",
    paypalCaptureId: "Kartentransaktion",
    holdCreated: {
      cta: "Schließen Sie Ihre Kartenzahlung ab, bevor die Reservierung abläuft, damit die Buchung bestätigt wird.",
    },
    paymentPending: {
      intro: "Ihre Daten sind reserviert. Schließen Sie die Kartenzahlung ab, damit Ihre Buchung bestätigt wird.",
      cta: "Kehren Sie zur Buchungsseite zurück, um Ihre Kartenzahlung abzuschließen.",
    },
    guestCancelled: {
      refundPending:
        "Unser Team bearbeitet Rückerstattungen manuell, zurück auf die Karte, mit der Sie bezahlt haben. Es kann einige Werktage dauern, bis sie erscheint.",
    },
    staffCancelled: {
      action: "Erstatten Sie den Betrag im Tilopay-Panel für die unten stehende Transaktion. Die Zahlung bleibt als refund_flagged markiert, bis Sie das tun.",
    },
  },
  fr: {
    paypalOrderId: "Référence de paiement",
    paypalCaptureId: "Transaction par carte",
    holdCreated: {
      cta: "Finalisez votre paiement par carte avant l'expiration de la réservation pour que votre séjour soit confirmé.",
    },
    paymentPending: {
      intro: "Vos dates sont bloquées. Finalisez le paiement par carte et votre réservation est confirmée.",
      cta: "Revenez sur la page de réservation pour finaliser votre paiement par carte.",
    },
    guestCancelled: {
      refundPending:
        "Notre équipe effectue les remboursements à la main, sur la carte utilisée pour le paiement. L'opération peut prendre quelques jours ouvrables.",
    },
    staffCancelled: {
      action: "Effectuez le remboursement dans le panneau Tilopay pour la transaction ci-dessous. Le paiement reste marqué refund_flagged jusque-là.",
    },
  },
  it: {
    paypalOrderId: "Riferimento di pagamento",
    paypalCaptureId: "Transazione con carta",
    holdCreated: {
      cta: "Completa il pagamento con carta prima che la prenotazione scada e il tuo soggiorno sarà confermato.",
    },
    paymentPending: {
      intro: "Le tue date sono bloccate. Completa il pagamento con carta e la prenotazione sarà confermata.",
      cta: "Torna alla pagina di prenotazione per completare il pagamento con carta.",
    },
    guestCancelled: {
      refundPending:
        "Il nostro team gestisce i rimborsi a mano, sulla carta con cui hai pagato. Possono servire alcuni giorni lavorativi perché compaia.",
    },
    staffCancelled: {
      action: "Emetti il rimborso nel pannello Tilopay per la transazione qui sotto. Il pagamento resta segnato come refund_flagged finché non lo fai.",
    },
  },
  pt: {
    paypalOrderId: "Referência de pagamento",
    paypalCaptureId: "Transação com cartão",
    holdCreated: {
      cta: "Conclua o pagamento com cartão antes que a reserva expire para que sua estadia seja confirmada.",
    },
    paymentPending: {
      intro: "Suas datas estão reservadas. Conclua o pagamento com cartão e sua reserva fica confirmada.",
      cta: "Volte à página de reserva para concluir seu pagamento com cartão.",
    },
    guestCancelled: {
      refundPending:
        "Nossa equipe faz os reembolsos manualmente, para o cartão usado no pagamento. Pode levar alguns dias úteis para aparecer.",
    },
    staffCancelled: {
      action: "Emita o reembolso no painel da Tilopay para a transação abaixo. O pagamento fica marcado como refund_flagged até você fazer isso.",
    },
  },
  he: {
    paypalOrderId: "אסמכתת תשלום",
    paypalCaptureId: "עסקת כרטיס אשראי",
    holdCreated: {
      cta: "השלימו את התשלום בכרטיס האשראי לפני שתוקף השמירה יפוג, וההזמנה תאושר.",
    },
    paymentPending: {
      intro: "התאריכים שלכם שמורים. השלימו את התשלום בכרטיס האשראי וההזמנה תאושר.",
      cta: "חזרו לעמוד ההזמנה כדי להשלים את התשלום בכרטיס האשראי.",
    },
    guestCancelled: {
      refundPending:
        "הצוות שלנו מבצע החזרים באופן ידני, לכרטיס שבו שילמתם. ייתכן שיחלפו כמה ימי עסקים עד שההחזר יופיע.",
    },
    staffCancelled: {
      action: "בצעו את ההחזר בלוח הבקרה של Tilopay עבור העסקה שלהלן. התשלום מסומן כ-refund_flagged עד שתעשו זאת.",
    },
  },
  hi: {
    paypalOrderId: "भुगतान संदर्भ",
    paypalCaptureId: "कार्ड लेन-देन",
    holdCreated: {
      cta: "होल्ड समाप्त होने से पहले अपना कार्ड भुगतान पूरा करें, ताकि आपकी बुकिंग कन्फ़र्म हो जाए।",
    },
    paymentPending: {
      intro: "आपकी तारीखें होल्ड पर हैं। कार्ड भुगतान पूरा करें और आपकी बुकिंग कन्फ़र्म हो जाएगी।",
      cta: "अपना कार्ड भुगतान पूरा करने के लिए बुकिंग पेज पर लौटें।",
    },
    guestCancelled: {
      refundPending:
        "हमारी टीम रिफ़ंड मैन्युअल रूप से उसी कार्ड पर भेजती है जिससे आपने भुगतान किया था। इसे दिखने में कुछ कार्यदिवस लग सकते हैं।",
    },
    staffCancelled: {
      action: "नीचे दिए गए लेन-देन के लिए Tilopay पैनल में रिफ़ंड जारी करें। जब तक आप ऐसा नहीं करते, भुगतान refund_flagged के रूप में चिह्नित रहेगा।",
    },
  },
  nl: {
    paypalOrderId: "Betalingsreferentie",
    paypalCaptureId: "Kaarttransactie",
    holdCreated: {
      cta: "Rond je kaartbetaling af voordat de reservering verloopt, dan is je boeking bevestigd.",
    },
    paymentPending: {
      intro: "Je data zijn vastgehouden. Rond de kaartbetaling af en je boeking is bevestigd.",
      cta: "Ga terug naar de boekingspagina om je kaartbetaling af te ronden.",
    },
    guestCancelled: {
      refundPending:
        "Ons team betaalt terug met de hand, naar de kaart waarmee je hebt betaald. Het kan een paar werkdagen duren voordat het zichtbaar is.",
    },
    staffCancelled: {
      action: "Betaal terug in het Tilopay-paneel voor de transactie hieronder. De betaling blijft gemarkeerd als refund_flagged tot je dat doet.",
    },
  },
};
