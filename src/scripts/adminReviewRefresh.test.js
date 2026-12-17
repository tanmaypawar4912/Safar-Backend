import test from "node:test";
import assert from "node:assert/strict";
import Review from "../models/Review.js";
import { getAdminReviews } from "../controllers/reviewController.js";

test("admin reviews read the database each time, order newest first and prevent private response caching", async () => {
  const originalFind = Review.find;
  const older = { _id: "old", rating: 5, title: "Previous review", comment: "On time" };
  const latest = { _id: "new", rating: 3, title: "New feedback", comment: "Delivery completed" };
  let records = [older];
  let reads = 0;
  Review.find = (filter) => {
    reads += 1;
    assert.deepEqual(filter, {});
    return {
      populate(paths) {
        assert.deepEqual(paths.map((path) => path.path), ["customer", "driver", "booking"]);
        return this;
      },
      sort(order) {
        assert.deepEqual(order, { createdAt: -1, _id: -1 });
        return this;
      },
      limit(count) {
        assert.equal(count, 500);
        return this;
      },
      async lean() { return [...records]; },
    };
  };
  async function readReviews() {
    const response = {
      headers: {},
      set(key, value) { this.headers[key] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; },
    };
    await getAdminReviews({}, response, (error) => { throw error; });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["Cache-Control"], "private, no-store");
    assert.equal(response.body.success, true);
    return response.body.reviews;
  }
  try {
    assert.deepEqual(await readReviews(), [older]);
    records = [latest, older];
    assert.deepEqual(await readReviews(), [latest, older]);
    assert.equal(reads, 2);
  } finally {
    Review.find = originalFind;
  }
});
