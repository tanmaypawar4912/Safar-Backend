import test from "node:test";
import assert from "node:assert/strict";
import {
  getRecentReviewableBookings,
  emitCustomerReviewReminder,
  registerCustomerReviewSocketServer,
} from "../services/customerReviewReminder.js";

const now = Date.parse("2026-12-17T10:00:00Z");
const customerId = "12345678901234567890abcd";
const ownership = { $or: [{ customer: customerId }, { statusHistory: { $elemMatch: { status: "pending", changedBy: customerId } } }] };
function delivery(id, offset) {
  return { _id: id, bookingCode: id, statusHistory: [{ status: "delivered", createdAt: new Date(now - offset) }] };
}

test("recent review invitations require ownership and recent delivered status, excluding already reviewed bookings", async () => {
  const records = [delivery("first", 5000), delivery("second", 2000), delivery("reviewed", 1000), delivery("old", 86400001)];
  records.push({ _id: "not-delivered", bookingCode: "not-delivered", statusHistory: [{ status: "pending", createdAt: new Date(now) }] });
  const bookingsModel = {
    find(query) {
      assert.deepEqual(query, { $and: [ownership, { status: "delivered", statusHistory: { $elemMatch: { status: "delivered", createdAt: { $gte: new Date(now - 86400000) } } } }] });
      return { select: () => ({ lean: async () => records }) };
    },
  };
  const reviewsModel = {
    find(query) {
      assert.deepEqual(query.booking.$in, records.map((record) => record._id));
      return { select: () => ({ lean: async () => [{ booking: "reviewed" }] }) };
    },
  };
  const result = await getRecentReviewableBookings(ownership, { now, bookingsModel, reviewsModel });
  assert.deepEqual(result.map((item) => item.bookingId), ["second", "first"]);
  assert.deepEqual(Object.keys(result[0]).sort(), ["bookingCode", "bookingId", "deliveredAt"]);
});

test("no deliveries means no extra review query", async () => {
  const result = await getRecentReviewableBookings(ownership, {
    bookingsModel: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
    reviewsModel: { find() { throw new Error("unnecessary query"); } },
    now,
  });
  assert.deepEqual(result, []);
});

test("delivery event only signals the authenticated customer's room without booking data", () => {
  const emissions = [];
  registerCustomerReviewSocketServer({ to: (room) => ({ emit: (...args) => emissions.push([room, ...args]) }) });
  try {
    emitCustomerReviewReminder(customerId);
    emitCustomerReviewReminder("invalid");
    assert.deepEqual(emissions, [[`customer:${customerId}`, "review:delivery-completed"]]);
  } finally {
    registerCustomerReviewSocketServer(null);
  }
  assert.doesNotThrow(() => emitCustomerReviewReminder(customerId));
});
