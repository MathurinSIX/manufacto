export function parseSquarePaymentId(paymentType: string | null | undefined): string | null {
  if (!paymentType) {
    return null;
  }
  if (paymentType.startsWith("square:")) {
    const paymentId = paymentType.slice("square:".length).trim();
    return paymentId.length > 0 ? paymentId : null;
  }
  return null;
}

/** Ledger payment_type for Square catalog fulfillments (idempotent per payment). */
export function squareLedgerPaymentType(
  kind: string,
  paymentId: string,
): string {
  return `square:${kind}:${paymentId.trim()}`;
}

export function formatPaymentTypeLabel(paymentType: string): string {
  if (paymentType === "credits" || paymentType === "credit") {
    return "Crédits";
  }
  if (paymentType === "stripe") {
    return "Stripe";
  }
  if (paymentType === "admin") {
    return "Admin";
  }
  if (paymentType === "square" || paymentType.startsWith("square:")) {
    return "Square";
  }
  if (paymentType === "gift_card" || paymentType.startsWith("gift_card:")) {
    return "Carte cadeau";
  }
  if (
    paymentType.startsWith("credit_common_pot:") ||
    paymentType.startsWith("common_pot:")
  ) {
    return "Pot commun";
  }
  if (
    paymentType.startsWith("credit_expiry:") ||
    paymentType.startsWith("subscription_expiry:")
  ) {
    return "Expiration";
  }
  if (paymentType.startsWith("subscription:")) {
    return "Abonnement";
  }
  if (paymentType.startsWith("ceramique_course_mirror:")) {
    return "Lié au cours céramique";
  }
  if (paymentType.startsWith("discovery_pack_mirror:")) {
    return "Lié au pack découverte";
  }
  return paymentType;
}
