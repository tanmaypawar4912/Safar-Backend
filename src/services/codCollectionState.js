/**
 * Shared COD collection rules. A paid flag alone cannot prove who collected the cash.
 * For old records with incomplete/incorrect attribution, an admin may request
 * a fresh attestation; only the assigned driver may actually supply it.
 */
export function normalizeCodId(value) {
  if (value == null) return "";
  if (typeof value === "object") {
    if (typeof value.toHexString === "function") return value.toHexString();
    if (value._id != null && value._id !== value) return normalizeCodId(value._id);
    return "";
  }
  return String(value).trim();
}

function validTimestamp(value) {
  return Boolean(value) && Number.isFinite(new Date(value).getTime());
}

export function getCodCollectionState(booking, driverId) {
  const payment = booking?.payment ?? {};
  const correction = payment.cashCollectionCorrection ?? {};
  const collectorId = normalizeCodId(payment.cashCollectedBy);
  const assignedDriverId = normalizeCodId(booking?.driver);
  const actorId = normalizeCodId(driverId);
  const isDeliveredCod = booking?.status === "delivered" && booking?.paymentMethod === "cash_on_delivery";
  const isPaid = isDeliveredCod && booking?.paymentStatus === "paid";
  const hasDriverReport = isPaid && Boolean(collectorId);
  const hasCollectionTimestamp = validTimestamp(payment.cashCollectedAt);
  const isVerified = isPaid && validTimestamp(payment.cashCollectionVerifiedAt);
  const isAssignedDriver = Boolean(assignedDriverId) && actorId === assignedDriverId;
  const collectorMatchesAssigned = Boolean(assignedDriverId) && collectorId === assignedDriverId;
  // Do not rewrite finalized or reconciliation-required financial records when
  // attribution conflicts. Those need a separate audited ledger review.
  const legacyEligible = !booking?.financialSnapshot?.calculationStatus ||
    booking.financialSnapshot.calculationStatus === "legacy";
  const hasRequest = validTimestamp(correction.requestedAt);
  const correctionPending = hasRequest && !validTimestamp(correction.reconfirmedAt);
  const correctionMatches = correctionPending &&
    normalizeCodId(correction.assignedDriver) === assignedDriverId &&
    normalizeCodId(correction.previousCollector) === collectorId &&
    Boolean(normalizeCodId(correction.requestedBy));
  const correctionEligible = isPaid && Boolean(assignedDriverId) && !isVerified &&
    payment.cashCollectedAt == null && !collectorMatchesAssigned && legacyEligible;

  return {
    collectorId,
    assignedDriverId,
    hasDriverReport,
    hasCollectionTimestamp,
    isVerified,
    collectorMatchesAssigned,
    correctionPending,
    canRequestCorrection: correctionEligible && !hasRequest,
    canAdminVerify: isPaid && collectorMatchesAssigned && hasCollectionTimestamp &&
      !isVerified && !correctionPending,
    needsDriverReconfirmation: isPaid && isAssignedDriver && collectorMatchesAssigned &&
      payment.cashCollectedAt == null && !isVerified && !correctionPending,
    canDriverCorrect: correctionEligible && isAssignedDriver && correctionMatches,
    canMarkCollected: isDeliveredCod && isAssignedDriver &&
      ["unpaid", "pending", "failed"].includes(booking?.paymentStatus) &&
      !validTimestamp(payment.cashCollectionVerifiedAt) &&
      !payment.cashCollectedBy && payment.cashCollectedAt == null,
  };
}
