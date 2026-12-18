import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Booking from "../models/Booking.js";
import { getDriverCompletedJobs } from "../controllers/driverHistoryController.js";

for (const search of ["", "LG-MVKWBK9R-1DE08626"]) {
  test("completed list and count use the same typed driver filter " + (search || "without search"), async t => {
    const driver = new mongoose.Types.ObjectId();
    let match, count;
    // Intercept at the database boundary, after Mongoose query casting.
    t.mock.method(Booking.collection, "aggregate", pipeline => {
      match = pipeline[0].$match;
      return { toArray: async () => [] };
    });
    t.mock.method(Booking.collection, "countDocuments", async filter => {
      count = filter;
      return 0;
    });
    const res = { status(code) { this.code = code; return this; }, json() {} };
    await getDriverCompletedJobs({ user: { userId: driver.toHexString() }, query: { search } }, res);
    assert.equal(res.code, 200);
    assert.ok(match.driver instanceof mongoose.Types.ObjectId);
    assert.ok(match.driver.equals(driver));
    assert.equal(match.status, "delivered");
    assert.deepEqual(match, count);
    if (search) assert.ok(match.$or[0].bookingCode.test(search));
  });
}
