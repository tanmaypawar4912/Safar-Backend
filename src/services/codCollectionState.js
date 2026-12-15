/**
 * Shared COD collection state rules.
 *
 * A driver report is not admin-verifiable until both the reporting driver and
 * server-recorded collection timestamp exist. Legacy reports that have the
 * driver reference but no timestamp can only be repaired by that same driver.
 */
function normalizeId(value) {
  if (value == null) return "";
  if (typeof value === "object") {
    if (value._id != null) return String(value._id);
    if (typeof value.toString === "function") return String(value);
  }
  return String(value);
}

export function getCodCollectionState(booking, driverId) {
  const payment = booking?.payment ?? {};
  const collectorId = normalizeId(payment.cashCollectedBy);
  const hasDriverReport = booking?.paymentStatus === "paid" && Boolean(collectorId);
  const hasCollectionTimestamp = Boolean(payment.cashCollectedAt);
  const isVerified = Boolean(payment.cashCollectionVerifiedAt);
  const isReportingDriver = Boolean(driverId) && collectorId === String(driverId);

  return {
    collectorId,
    hasDriverReport,
    hasCollectionTimestamp,
    isVerified,
    canAdminVerify: hasDriverReport && hasCollectionTimestamp && !isVerified,
    needsDriverReconfirmation:
      hasDriverReport && !hasCollectionTimestamp && isReportingDriver && !isVerified,
  };
}
