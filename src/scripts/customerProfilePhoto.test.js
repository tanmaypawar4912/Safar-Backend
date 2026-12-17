import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { receiveCustomerPhoto } from "../middleware/customerPhotoUpload.js";
import { validateImageSignature } from "../middleware/validateImageSignature.js";

// Controller dependencies are mocked; never connect to Atlas or Cloudinary.
process.env.CLOUDINARY_CLOUD_NAME ||= "test-only";
process.env.CLOUDINARY_API_KEY ||= "test-only";
process.env.CLOUDINARY_API_SECRET ||= "test-only";
const { createCustomerPhotoHandlers } = await import("../controllers/customerProfilePhotoController.js");

const owner = "507f191e810c19729de860ea";
const oldId = `logigo/customers/${owner}/profile-photos/old`;
function setup(previous, failWrite = false) {
  const updates = [];
  const destroyed = [];
  const cloud = { uploader: {
    upload_stream(options, callback) {
      return { end(buffer) {
        assert.ok(Buffer.isBuffer(buffer));
        assert.equal(options.resource_type, "image");
        callback(null, { public_id: options.public_id, secure_url: "https://example.test/photo.jpg" });
      } };
    },
    async destroy(id) { destroyed.push(id); },
  } };
  const users = { findOneAndUpdate(filter, update, options) {
    updates.push({ filter, update, options });
    return { async select() {
      if (failWrite) throw new Error("test database error");
      return previous;
    } };
  } };
  const reply = {
    code: 0, body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const req = { user: { userId: owner, role: "customer" }, file: { buffer: Buffer.from([255, 216, 255]) } };
  return { ...createCustomerPhotoHandlers({ users, cloud }), req, reply, updates, destroyed };
}

test("customer upload stores the photo URL and managed ID for the authenticated owner", async () => {
  const ctx = setup({ customerProfileImagePublicId: oldId });
  await ctx.uploadCustomerPhoto(ctx.req, ctx.reply);
  assert.equal(ctx.reply.code, 200);
  assert.equal(ctx.reply.body.profileImage, "https://example.test/photo.jpg");
  assert.deepEqual(ctx.updates[0].filter, { _id: owner, role: "customer", isActive: true });
  const value = ctx.updates[0].update.$set;
  assert.equal(value.profileImage, ctx.reply.body.profileImage);
  assert.ok(value.customerProfileImagePublicId.startsWith(`logigo/customers/${owner}/profile-photos/`));
  assert.notEqual(value.customerProfileImagePublicId, oldId);
  assert.deepEqual(ctx.destroyed, [oldId]);
});

test("removing a profile photo clears the DB fields and destroys the managed photo", async () => {
  const ctx = setup({ customerProfileImagePublicId: oldId });
  await ctx.removeCustomerPhoto(ctx.req, ctx.reply);
  assert.equal(ctx.reply.code, 200);
  assert.equal(ctx.reply.body.profileImage, null);
  assert.deepEqual(ctx.updates[0].update.$set, { profileImage: null, customerProfileImagePublicId: null });
  assert.deepEqual(ctx.destroyed, [oldId]);
});

test("legacy, missing and other-owner asset IDs are not sent to Cloudinary for destruction", async () => {
  for (const id of [undefined, "logigo/customers/other/profile-photos/old", "https://other.test/image.jpg"]) {
    const ctx = setup({ customerProfileImagePublicId: id });
    await ctx.removeCustomerPhoto(ctx.req, ctx.reply);
    assert.equal(ctx.reply.code, 200);
    assert.deepEqual(ctx.destroyed, []);
  }
});

test("non-customers cannot upload or remove customer photos", async () => {
  const ctx = setup({});
  ctx.req.user.role = "driver";
  await ctx.uploadCustomerPhoto(ctx.req, ctx.reply);
  assert.equal(ctx.reply.code, 403);
  await ctx.removeCustomerPhoto(ctx.req, ctx.reply);
  assert.equal(ctx.reply.code, 403);
  assert.equal(ctx.updates.length, 0);
  assert.equal(ctx.destroyed.length, 0);
});

test("inactive/missing customer does not retain the newly uploaded photo", async () => {
  const ctx = setup(null);
  await ctx.uploadCustomerPhoto(ctx.req, ctx.reply);
  assert.equal(ctx.reply.code, 404);
  assert.deepEqual(ctx.destroyed, [ctx.updates[0].update.$set.customerProfileImagePublicId]);
});

test("an uncertain database write does not delete an image that may already be referenced", async () => {
  const ctx = setup({}, true);
  await ctx.uploadCustomerPhoto(ctx.req, ctx.reply);
  assert.equal(ctx.reply.code, 500);
  assert.deepEqual(ctx.destroyed, []);
});

test("missing selection does not start an upload", async () => {
  const ctx = setup({});
  delete ctx.req.file;
  await ctx.uploadCustomerPhoto(ctx.req, ctx.reply);
  assert.equal(ctx.reply.code, 400);
  assert.equal(ctx.updates.length, 0);
});

test("multipart parser accepts one valid JPG and rejects a spoofed image, unsupported MIME and oversized file", async (t) => {
  const app = express();
  app.post("/photo", receiveCustomerPhoto, validateImageSignature, (req, res) =>
    res.status(req.file ? 200 : 400).json({ success: Boolean(req.file) }));
  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/photo`;
  async function send(bytes, type) {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type }), "photo.jpg");
    const reply = await fetch(endpoint, { method: "POST", body: form });
    await reply.text();
    return reply.status;
  }
  assert.equal(await send(Buffer.from([255, 216, 255, 0]), "image/jpeg"), 200);
  assert.equal(await send(Buffer.from("bad"), "image/jpeg"), 422);
  assert.equal(await send(Buffer.from("bad"), "image/svg+xml"), 400);
  assert.equal(await send(Buffer.alloc(8 * 1024 * 1024 + 1), "image/jpeg"), 413);
});
