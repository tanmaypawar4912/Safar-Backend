import test from "node:test";
import assert from "node:assert/strict";
import { getCodCollectionState } from "../services/codCollectionState.js";

const driverId = "driver-123";

test("admin can verify a paid COD record after driver and timestamp are present", () => {
  const state = getCodCollectionState({
    paymentStatus: "paid",
    payment: { cashCollectedBy: driverId, cashCollectedAt: new Date() },
  });
  assert.equal(state.canAdminVerify, true);
  assert.equal(state.needsDriverReconfirmation, false);
});

test("legacy driver report without timestamp requires the same driver to reconfirm", () => {
  const booking = { paymentStatus: "paid", payment: { cashCollectedBy: driverId, cashCollectedAt: null } };
  const state = getCodCollectionState(booking, driverId);
  assert.equal(state.canAdminVerify, false);
  assert.equal(state.needsDriverReconfirmation, true);
});

test("a different driver cannot repair a legacy collection report", () => {
  const state = getCodCollectionState({
    paymentStatus: "paid",
    payment: { cashCollectedBy: driverId, cashCollectedAt: null },
  }, "another-driver");
  assert.equal(state.needsDriverReconfirmation, false);
  assert.equal(state.canAdminVerify, false);
});

test("paid COD without a driver report cannot be verified or driver-reconfirmed", () => {
  const state = getCodCollectionState({ paymentStatus: "paid", payment: {} }, driverId);
  assert.equal(state.canAdminVerify, false);
  assert.equal(state.needsDriverReconfirmation, false);
});

test("a verified COD record is no longer eligible for verification", () => {
  const state = getCodCollectionState({
    paymentStatus: "paid",
    payment: {
      cashCollectedBy: driverId,
      cashCollectedAt: new Date(),
      cashCollectionVerifiedAt: new Date(),
    },
  }, driverId);
  assert.equal(state.canAdminVerify, false);
  assert.equal(state.needsDriverReconfirmation, false);
  assert.equal(state.isVerified, true);
});
