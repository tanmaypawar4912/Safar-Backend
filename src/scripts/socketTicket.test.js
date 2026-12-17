import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { issueSocketTicket, verifySocketTicket } from "../utils/socketTicket.js";

const secret = "test-only-access-key-for-socket-ticket-suite";
const userId = "aaaaaaaaaaaaaaaaaaaaaaaa";
const now = () => Math.floor(Date.now() / 1000);
const issue = (expires = now() + 600) => issueSocketTicket({ userId, accessExpiresAt: expires }, secret);

test("socket ticket has a one-minute handshake window and preserves the access lease", () => {
  const expires = now() + 600;
  const ticket = issue(expires);
  const claims = jwt.decode(ticket);
  assert.equal(claims.exp - claims.iat, 60);
  assert.equal(claims.sessionExp, expires);
  assert.deepEqual(verifySocketTicket(ticket, secret), { userId, exp: expires });
});

test("ticket cannot be used as an access or refresh JWT and access JWT is not a socket ticket", () => {
  const ticket = issue();
  assert.throws(() => jwt.verify(ticket, secret));
  assert.throws(() => jwt.verify(ticket, "other-refresh-key"));
  const accessToken = jwt.sign({ userId, role: "driver" }, secret, { expiresIn: "15m" });
  assert.throws(() => verifySocketTicket(accessToken, secret));
});

test("a ticket is limited by the remaining access session", () => {
  const expires = now() + 10;
  const ticket = issue(expires);
  assert.equal(jwt.decode(ticket).exp, expires);
  assert.equal(verifySocketTicket(ticket, secret).exp, expires);
});

test("tampered, wrong-key, blank and invalid ticket inputs are rejected", () => {
  const ticket = issue();
  const [header, payload, signature] = ticket.split(".");
  assert.throws(() => verifySocketTicket([header, payload, (signature[0] === "a" ? "b" : "a") + signature.slice(1)].join("."), secret));
  assert.throws(() => verifySocketTicket(ticket, "different-key"));
  assert.throws(() => verifySocketTicket("", secret));
  assert.throws(() => verifySocketTicket({ ticket }, secret));
});

test("invalid identifiers, expired sessions and overlong session leases cannot issue a ticket", () => {
  assert.throws(() => issueSocketTicket({ userId: "not-a-user-id", accessExpiresAt: now() + 600 }, secret));
  assert.throws(() => issue(now() - 1));
  assert.throws(() => issue(now() + 3600));
});

test("expired tickets and tickets with a wrong audience or wrong purpose cannot connect", async () => {
  const { createHmac } = await import("node:crypto");
  const key = createHmac("sha256", secret).update("safar:socket-ticket:signing-key:v1").digest();
  const claims = { purpose: "socket-handshake", sessionExp: now() + 600 };
  const options = { algorithm: "HS256", subject: userId, issuer: "safar-logistics", audience: "safar-realtime-socket" };
  assert.throws(() => verifySocketTicket(jwt.sign(claims, key, { ...options, expiresIn: -1 }), secret));
  assert.throws(() => verifySocketTicket(jwt.sign(claims, key, { ...options, audience: "other-api", expiresIn: 60 }), secret));
  assert.throws(() => verifySocketTicket(jwt.sign({ ...claims, purpose: "api" }, key, { ...options, expiresIn: 60 }), secret));
});
