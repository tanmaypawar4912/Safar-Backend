import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Booking from "../models/Booking.js";
import DriverActivity from "../models/DriverActivity.js";
import { buildBookingLedgerEntries } from "../services/financialLedgerLogic.js";

// The controller imports configuration; these isolated tests use fake local
// settings and mock every model operation. Never connect to an actual database.
Object.assign(process.env, {
  NODE_ENV: "test",
  MONGODB_URI: "mongodb://127.0.0.1:27017/cod_recovery_test",
  JWT_ACCESS_SECRET: "test-access-only",
  JWT_REFRESH_SECRET: "test-refresh-only",
  CLIENT_URL: "http://localhost:5173",
  MAPBOX_ACCESS_TOKEN: "test-only",
  TRUST_PROXY: "0",
});
const { markCashCollected, adminSettleCash } = await import("../controllers/paymentController.js");

const id = () => new mongoose.Types.ObjectId();
const driver = id(), admin = id(), stranger = id();
const originalPaidAt = new Date("2026-11-16T10:00:00Z");
const makeBooking = (collector = admin) => ({
  _id: id(), bookingCode: "LG-TEST-LEGACY",
  customer: id(), driver, vehicle: id(), status: "delivered",
  paymentMethod: "cash_on_delivery", paymentStatus: "paid",
  payment: { cashCollectedBy: collector, paidAt: originalPaidAt, cashCollectedAt: null },
  fare: { finalFare: 557.02 }, financialSnapshot: { calculationStatus: "legacy" },
});

function readPath(object, path) {
  return path.split(".").reduce((val, key) => val?.[key], object);
}
function equals(actual, expected) {
  if (expected === null) return actual == null;
  if (expected instanceof Date) return actual instanceof Date && +actual === +expected;
  if (expected && typeof expected === "object" && "$in" in expected) return expected.$in.includes(actual);
  return String(actual) === String(expected);
}
function matches(object, filter) {
  return Object.entries(filter).every(([key, expected]) =>
    key === "$or" ? expected.some((part) => matches(object, part)) : equals(readPath(object, key), expected)
  );
}
function setPath(object, path, value) {
  const keys = path.split(".");
  let parent = object;
  for (const key of keys.slice(0, -1)) parent = parent[key] ??= {};
  parent[keys.at(-1)] = value;
}

async function runScenario(booking, task) {
  const originals = [Booking.findOne, Booking.findOneAndUpdate, Booking.findById, DriverActivity.create];
  const activity = [];
  let writes = 0;
  Booking.findOne = async (filter) => matches(booking, filter) ? booking : null;
  Booking.findOneAndUpdate = async (filter, update) => {
    if (!matches(booking, filter)) return null;
    writes++;
    for (const [path, value] of Object.entries(update.$set ?? {})) setPath(booking, path, value);
    return booking;
  };
  Booking.findById = () => ({ lean: async () => booking });
  DriverActivity.create = async (entry) => { activity.push(entry); return entry; };
  const invoke = async (handler, actor, body = {}) => {
    const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(data) { this.data = data; return this; } };
    await handler({ params: { bookingId: booking._id }, user: { userId: actor }, body }, response);
    return response;
  };
  try { await task({ invoke, activity, writes: () => writes }); }
  finally { [Booking.findOne, Booking.findOneAndUpdate, Booking.findById, DriverActivity.create] = originals; }
}

test("same-driver historic report requires confirmation before admin verification; original paidAt and fare unchanged", async () => {
  const booking = makeBooking(driver);
  await runScenario(booking, async ({ invoke, writes }) => {
    assert.equal((await invoke(adminSettleCash, admin)).statusCode, 409);
    assert.equal((await invoke(markCashCollected, stranger, { confirmReceived: true })).statusCode, 404);
    assert.equal((await invoke(markCashCollected, driver)).statusCode, 400);
    assert.equal(writes(), 0);
    assert.equal((await invoke(markCashCollected, driver, { confirmReceived: true })).data.reconfirmedLegacyRecord, true);
    assert.equal(booking.payment.paidAt, originalPaidAt);
    assert.equal(booking.fare.finalFare, 557.02);
    assert.ok(booking.payment.cashCollectedAt instanceof Date);
    assert.equal((await invoke(markCashCollected, driver, { confirmReceived: true })).data.alreadyRecorded, true);
    assert.equal((await invoke(adminSettleCash, admin)).data.success, true);
    assert.equal((await invoke(adminSettleCash, admin)).data.alreadyVerified, true);
    assert.equal(writes(), 2);
    assert.deepEqual(buildBookingLedgerEntries(booking), []);
  });
});

test("mismatched legacy reporter: admin requests correction, only assigned driver confirms, then admin verifies", async () => {
  const booking = makeBooking();
  await runScenario(booking, async ({ invoke, activity, writes }) => {
    assert.equal((await invoke(adminSettleCash, admin)).statusCode, 409);
    assert.equal((await invoke(markCashCollected, driver, { confirmReceived: true })).statusCode, 409);
    assert.equal((await invoke(adminSettleCash, admin, { action: "request_reconfirmation", reason: "short" })).statusCode, 400);
    assert.equal(writes(), 0);
    const request = { action: "request_reconfirmation", reason: "Historical reporter does not match the assigned driver; request direct confirmation." };
    assert.equal((await invoke(adminSettleCash, admin, request)).data.success, true);
    assert.equal(booking.payment.cashCollectedBy, admin);
    assert.equal(booking.payment.cashCollectedAt, null);
    assert.equal(booking.payment.cashCollectionVerifiedAt, undefined);
    assert.equal((await invoke(adminSettleCash, admin, request)).statusCode, 409);
    assert.equal((await invoke(adminSettleCash, admin)).statusCode, 409);
    assert.equal((await invoke(markCashCollected, stranger, { confirmReceived: true })).statusCode, 404);
    assert.equal((await invoke(markCashCollected, driver)).statusCode, 400);
    const repaired = await invoke(markCashCollected, driver, { confirmReceived: true });
    assert.equal(repaired.data.correctedAttribution, true);
    assert.equal(booking.payment.cashCollectedBy, driver);
    assert.equal(booking.payment.cashCollectionCorrection.previousCollector, admin);
    assert.equal(booking.payment.cashCollectionCorrection.previousPaidAt, originalPaidAt);
    assert.equal(booking.payment.cashCollectionCorrection.requestedBy, admin);
    assert.equal(booking.payment.cashCollectionCorrection.reconfirmedBy, driver);
    assert.equal(booking.payment.paidAt, originalPaidAt);
    assert.equal(booking.fare.finalFare, 557.02);
    assert.equal((await invoke(adminSettleCash, admin)).data.success, true);
    assert.equal((await invoke(adminSettleCash, admin)).data.alreadyVerified, true);
    assert.equal((await invoke(markCashCollected, driver, { confirmReceived: true })).data.alreadyRecorded, true);
    assert.equal(writes(), 3);
    assert.equal(activity.length, 3);
    assert.deepEqual(buildBookingLedgerEntries(booking), []);
  });
});

test("a finalized misattributed COD payment cannot be corrected or verified by this legacy flow", async () => {
  const booking = makeBooking();
  booking.financialSnapshot.calculationStatus = "finalized";
  await runScenario(booking, async ({ invoke, writes }) => {
    assert.equal((await invoke(adminSettleCash, admin, { action: "request_reconfirmation", reason: "Check historical evidence" })).statusCode, 409);
    assert.equal((await invoke(markCashCollected, driver, { confirmReceived: true })).statusCode, 409);
    assert.equal(writes(), 0);
  });
});
