import { getCodCollectionState } from "./codCollectionState.js";

function paise(value) {
  const amount = Math.round(value * 100);
  return typeof value === "number" && Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
}

// Only resume the original gateway order. Never create a second order from history.
export function canResumePayment(b) {
  const p = b.payment;
  return b.status === "delivered" && b.paymentMethod === "online" &&
    b.paymentStatus === "pending" && !b.checkoutIntentId &&
    Boolean(p?.gatewayOrderId) && !p.gatewayPaymentId && !p.paidAt &&
    !p.signatureVerified && p.currency === "INR" && paise(p.amount) > 0 &&
    paise(p.amount) === paise(b.fare?.finalFare ?? b.fare?.estimatedFare);
}

// Accept a lean cursor so page limits never affect totals.
export async function customerSpending(bookings) {
  let spent = 0, outstanding = 0, value = 0, needsReview = 0;
  const receipts = new Set();
  for await (const b of bookings) {
    if (b.status !== "delivered") continue;
    const fare = paise(b.fare?.finalFare ?? b.fare?.estimatedFare);
    value += fare;
    if (b.paymentStatus === "refunded") continue;
    const p = b.payment ?? {};
    if (["unpaid", "pending", "failed"].includes(b.paymentStatus) &&
        !p.gatewayPaymentId && !p.paidAt && !p.cashCollectedAt && !p.cashCollectionVerifiedAt && !p.signatureVerified) {
      outstanding += fare;
      if (!fare) needsReview++;
      continue;
    }
    if (b.paymentStatus === "paid" && b.paymentMethod === "online" &&
        p.gatewayPaymentId && p.gatewayOrderId && p.paidAt && Number.isFinite(Date.parse(p.paidAt)) &&
        p.currency === "INR" && paise(p.amount) && !receipts.has(p.gatewayPaymentId)) {
      // Server-side captured-order reconciliation can lack a browser signature.
      receipts.add(p.gatewayPaymentId);
      spent += paise(p.amount);
    } else if (b.paymentMethod === "cash_on_delivery" && fare) {
      const state = getCodCollectionState(b);
      // COD collection records the full fare, without a gateway amount.
      if (state.isVerified || state.canAdminVerify) spent += fare;
      else needsReview++;
    } else needsReview++;
  }
  return { totalSpent: spent / 100, outstanding: outstanding / 100, bookingValue: value / 100, needsReview };
}
