/**
 * Kalawala's cancellation lines for bookings paid by SINPE Móvil or bank
 * transfer. The main copy (emailStrings.ts) names PayPal; a deposit has no
 * provider transaction, so staff send the money back by hand.
 */

import type { BookingLanguage } from "../../bookingSessions";
import type { ProviderEmailStrings } from "../types";

export const kalawalaDepositEmailStrings: Record<BookingLanguage, ProviderEmailStrings> = {
  en: {
    guestCancelled: {
      refundPending:
        "We will send your refund by SINPE Móvil or bank transfer. Our team sends refunds by hand, so it can take a few business days. We may contact you to confirm the account.",
    },
    staffCancelled: {
      action: "Refund the guest by SINPE Móvil or bank transfer: the full amount, except for stays over 28 nights, where the booking terms decide. Confirm with them which number or account to use.",
    },
  },
  es: {
    guestCancelled: {
      refundPending:
        "Te enviaremos el reembolso por SINPE Móvil o transferencia bancaria. Nuestro equipo hace los reembolsos a mano, así que puede tardar algunos días hábiles. Es posible que te contactemos para confirmar la cuenta.",
    },
    staffCancelled: {
      action: "Reembolsa al huésped por SINPE Móvil o transferencia bancaria: el monto completo, salvo en estadías de más de 28 noches, donde aplican los términos de la reserva. Confirma con el huésped a qué número o cuenta enviarlo.",
    },
  },
  de: {
    guestCancelled: {
      refundPending:
        "Wir senden Ihnen die Rückerstattung per SINPE Móvil oder Banküberweisung. Unser Team bearbeitet Rückerstattungen manuell, daher kann es einige Werktage dauern. Eventuell kontaktieren wir Sie, um das Konto zu bestätigen.",
    },
    staffCancelled: {
      action: "Erstatten Sie dem Gast das Geld per SINPE Móvil oder Banküberweisung: den vollen Betrag, außer bei Aufenthalten von mehr als 28 Nächten, für die die Buchungsbedingungen gelten. Klären Sie mit dem Gast, welche Nummer oder welches Konto verwendet werden soll.",
    },
  },
  fr: {
    guestCancelled: {
      refundPending:
        "Nous vous enverrons votre remboursement par SINPE Móvil ou virement bancaire. Notre équipe effectue les remboursements à la main, cela peut donc prendre quelques jours ouvrés. Nous vous contacterons peut-être pour confirmer le compte.",
    },
    staffCancelled: {
      action: "Remboursez le client par SINPE Móvil ou virement bancaire : la totalité du montant, sauf pour les séjours de plus de 28 nuits, soumis aux conditions de réservation. Confirmez avec lui le numéro ou le compte à utiliser.",
    },
  },
  it: {
    guestCancelled: {
      refundPending:
        "Ti invieremo il rimborso tramite SINPE Móvil o bonifico bancario. Il nostro team gestisce i rimborsi a mano, quindi possono servire alcuni giorni lavorativi. Potremmo contattarti per confermare il conto.",
    },
    staffCancelled: {
      action: "Rimborsa l'ospite tramite SINPE Móvil o bonifico bancario: l'intero importo, tranne per i soggiorni di oltre 28 notti, per cui valgono i termini della prenotazione. Conferma con l'ospite quale numero o conto usare.",
    },
  },
  pt: {
    guestCancelled: {
      refundPending:
        "Vamos enviar seu reembolso por SINPE Móvil ou transferência bancária. Nossa equipe faz os reembolsos manualmente, então pode levar alguns dias úteis. Talvez entremos em contato para confirmar a conta.",
    },
    staffCancelled: {
      action: "Reembolse o hóspede por SINPE Móvil ou transferência bancária: o valor total, exceto em estadias de mais de 28 noites, em que valem os termos da reserva. Confirme com o hóspede qual número ou conta usar.",
    },
  },
  he: {
    guestCancelled: {
      refundPending:
        "נשלח לכם את ההחזר ב-SINPE Móvil או בהעברה בנקאית. הצוות שלנו מבצע החזרים באופן ידני, ולכן זה עשוי לקחת כמה ימי עסקים. ייתכן שניצור איתכם קשר כדי לאשר את פרטי החשבון.",
    },
    staffCancelled: {
      action: "החזירו לאורח את הכסף ב-SINPE Móvil או בהעברה בנקאית: את מלוא הסכום, למעט בשהיות של יותר מ-28 לילות, שבהן חלים תנאי ההזמנה. ודאו עם האורח לאיזה מספר או חשבון לשלוח.",
    },
  },
  hi: {
    guestCancelled: {
      refundPending:
        "हम आपका रिफंड SINPE Móvil या बैंक ट्रांसफर से भेजेंगे। हमारी टीम रिफंड मैन्युअल रूप से भेजती है, इसलिए इसमें कुछ कार्यदिवस लग सकते हैं। खाते की पुष्टि के लिए हम आपसे संपर्क कर सकते हैं।",
    },
    staffCancelled: {
      action: "मेहमान को SINPE Móvil या बैंक ट्रांसफर से रिफंड भेजें: पूरी राशि, सिवाय 28 रातों से ज़्यादा की बुकिंग के, जिन पर बुकिंग की शर्तें लागू होती हैं। किस नंबर या खाते पर भेजनी है, इसकी पुष्टि मेहमान से करें।",
    },
  },
  nl: {
    guestCancelled: {
      refundPending:
        "We sturen je terugbetaling via SINPE Móvil of bankoverschrijving. Ons team verwerkt terugbetalingen handmatig, dus het kan een paar werkdagen duren. Mogelijk nemen we contact met je op om de rekening te bevestigen.",
    },
    staffCancelled: {
      action: "Betaal de gast terug via SINPE Móvil of bankoverschrijving: het volledige bedrag, behalve bij verblijven van meer dan 28 nachten, waarvoor de boekingsvoorwaarden gelden. Bevestig met de gast welk nummer of welke rekening je moet gebruiken.",
    },
  },
};
