import test from "node:test";
import assert from "node:assert/strict";
import { customerSpending, canResumePayment } from "../services/customerSpending.js";

const date = new Date("2026-10-26T07:45:00Z");
const pending = {
  status: "delivered", paymentMethod: "online", paymentStatus: "pending",
  fare: { finalFare: 1628.08 },
  payment: { amount: 1628.08, gatewayOrderId: "order_a", currency: "INR" },
};
const online = { ...pending, paymentStatus: "paid", payment: {
  ...pending.payment, signatureVerified: true, paidAt: date, gatewayPaymentId: "pay_a",
} };
const cash = { status: "delivered", paymentMethod: "cash_on_delivery", paymentStatus: "paid",
  driver: "driver1", fare: { finalFare: 100.15 },
  payment: { cashCollectedBy: "driver1", cashCollectedAt: date } };

test("only collected amounts count, independent of booking value or status changes", async () => {
  const result = await customerSpending([
    online, cash, pending, { ...pending, fare: { finalFare: 2594.56 }, paymentStatus: "unpaid" },
    { ...pending, paymentStatus: "failed" }, { ...online, paymentStatus: "refunded" },
    { ...cash, status: "cancelled" }, { ...cash, status: "assigned" },
  ]);
  assert.deepEqual(result, { totalSpent: 1728.23, outstanding: 5850.72, bookingValue: 9207.03, needsReview: 0 });
});

test("duplicate receipt, paid flag alone and misattributed COD require review", async () => {
  const result = await customerSpending([online, online, { ...online, payment: {} }, { ...cash, driver: "other" }]);
  assert.equal(result.totalSpent, 1628.08);
  assert.equal(result.needsReview, 3);
  assert.equal(result.outstanding, 0);
});

test("COD verification does not add a second payment, even beyond 50 orders", async () => {
  const verified = { ...cash, payment: { ...cash.payment, cashCollectionVerifiedAt: new Date() } };
  assert.equal((await customerSpending(Array(51).fill(verified))).totalSpent, 5107.65);
});

test("only a matching pending legacy order can resume", () => {
  assert.equal(canResumePayment(pending), true);
  for (const changes of [{ paymentStatus: "failed" }, { paymentStatus: "refunded" }, { status: "cancelled" },
    { payment: {} }, { checkoutIntentId: "checkout" }, { fare: { finalFare: 1 } }, { payment: online.payment }]) {
    assert.equal(canResumePayment({ ...pending, ...changes }), false);
  }
});
