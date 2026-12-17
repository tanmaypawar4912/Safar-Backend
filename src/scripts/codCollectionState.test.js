import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { getCodCollectionState } from "../services/codCollectionState.js";

const driverId = "driver-123";
const adminId = "admin-456";
const booking = (payment = {}, extra = {}) => ({
  driver: driverId,
  status: "delivered",
  paymentMethod: "cash_on_delivery",
  paymentStatus: "paid",
  payment,
  ...extra,
});

test("admin can verify a paid COD record after assigned driver and timestamp are present", () => {
  const state = getCodCollectionState(booking({ cashCollectedBy: driverId, cashCollectedAt: new Date() }));
  assert.equal(state.canAdminVerify, true);
  assert.equal(state.needsDriverReconfirmation, false);
});

test("legacy driver report without timestamp requires the assigned reporting driver to reconfirm", () => {
  const state = getCodCollectionState(booking({ cashCollectedBy: driverId, cashCollectedAt: null }), driverId);
  assert.equal(state.canAdminVerify, false);
  assert.equal(state.needsDriverReconfirmation, true);
  assert.equal(state.canRequestCorrection, false);
});

test("a different driver cannot repair a legacy collection report", () => {
  const state = getCodCollectionState(booking({ cashCollectedBy: driverId, cashCollectedAt: null }), "another-driver");
  assert.equal(state.needsDriverReconfirmation, false);
  assert.equal(state.canDriverCorrect, false);
  assert.equal(state.canAdminVerify, false);
});

test("paid COD without a driver report cannot verify or reconfirm without admin correction request", () => {
  const state = getCodCollectionState(booking(), driverId);
  assert.equal(state.canAdminVerify, false);
  assert.equal(state.needsDriverReconfirmation, false);
  assert.equal(state.canDriverCorrect, false);
  assert.equal(state.canRequestCorrection, true);
});

test("a verified COD record is no longer eligible for verification or correction", () => {
  const state = getCodCollectionState(booking({
    cashCollectedBy: driverId,
    cashCollectedAt: new Date(),
    cashCollectionVerifiedAt: new Date(),
  }), driverId);
  assert.equal(state.canAdminVerify, false);
  assert.equal(state.needsDriverReconfirmation, false);
  assert.equal(state.canRequestCorrection, false);
  assert.equal(state.isVerified, true);
});

test("mismatched historical reporter can only be corrected after an admin request", () => {
  const original = { cashCollectedBy: adminId, cashCollectedAt: null };
  const initial = getCodCollectionState(booking(original), driverId);
  assert.equal(initial.canRequestCorrection, true);
  assert.equal(initial.canDriverCorrect, false);
  assert.equal(initial.canAdminVerify, false);
  const requested = booking({ ...original, cashCollectionCorrection: {
    requestedAt: new Date(), requestedBy: adminId, assignedDriver: driverId, previousCollector: adminId,
  } });
  assert.equal(getCodCollectionState(requested, driverId).canDriverCorrect, true);
  assert.equal(getCodCollectionState(requested, "another-driver").canDriverCorrect, false);
  assert.equal(getCodCollectionState(requested).canAdminVerify, false);
  assert.equal(getCodCollectionState(requested).canRequestCorrection, false);
  const corrected = booking({ ...requested.payment, cashCollectedBy: driverId, cashCollectedAt: new Date(),
    cashCollectionCorrection: { ...requested.payment.cashCollectionCorrection, reconfirmedAt: new Date(), reconfirmedBy: driverId } });
  assert.equal(getCodCollectionState(corrected).canAdminVerify, true);
});

test("mismatched timestamped records, finalized records, and stale correction requests require manual evidence review", () => {
  const bad = booking({ cashCollectedBy: adminId, cashCollectedAt: new Date() });
  assert.equal(getCodCollectionState(bad).canAdminVerify, false);
  assert.equal(getCodCollectionState(bad).canRequestCorrection, false);
  const finalized = booking({ cashCollectedBy: adminId }, { financialSnapshot: { calculationStatus: "finalized" } });
  assert.equal(getCodCollectionState(finalized).canRequestCorrection, false);
  const stale = booking({ cashCollectedBy: "new-reporter", cashCollectionCorrection: {
    requestedAt: new Date(), requestedBy: adminId, assignedDriver: driverId, previousCollector: adminId,
  } });
  assert.equal(getCodCollectionState(stale, driverId).canDriverCorrect, false);
});

test("Mongoose ObjectIds and populated references compare correctly", () => {
  const id = new mongoose.Types.ObjectId();
  const actual = booking({ cashCollectedBy: { _id: id }, cashCollectedAt: new Date() }, { driver: id });
  assert.equal(getCodCollectionState(actual, id.toString()).collectorMatchesAssigned, true);
  assert.equal(getCodCollectionState(actual).canAdminVerify, true);
});

test("unpaid COD is eligible only for the assigned driver; online, refunded and conflicting records are blocked", () => {
  assert.equal(getCodCollectionState(booking({}, { paymentStatus: "unpaid" }), driverId).canMarkCollected, true);
  assert.equal(getCodCollectionState(booking({}, { paymentStatus: "unpaid" }), adminId).canMarkCollected, false);
  assert.equal(getCodCollectionState(booking({}, { paymentStatus: "refunded" }), driverId).canMarkCollected, false);
  assert.equal(getCodCollectionState(booking({ cashCollectedBy: adminId }, { paymentStatus: "unpaid" }), driverId).canMarkCollected, false);
  assert.equal(getCodCollectionState(booking({ cashCollectedBy: driverId, cashCollectedAt: new Date() }, { paymentMethod: "online" })).canAdminVerify, false);
});
