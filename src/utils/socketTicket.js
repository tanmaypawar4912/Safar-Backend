import crypto from "node:crypto";
import jwt from "jsonwebtoken";

const ISSUER = "safar-logistics";
const AUDIENCE = "safar-realtime-socket";
const PURPOSE = "socket-handshake";
const HANDSHAKE_TTL_SECONDS = 60;
const MAX_LEASE_SECONDS = 15 * 60;

function socketSigningKey(accessSecret) {
  if (typeof accessSecret !== "string" || !accessSecret) {
    throw new Error("Missing access signing secret.");
  }
  // Domain-separated key: the access-token verifier cannot accept this ticket.
  return crypto.createHmac("sha256", accessSecret)
    .update("safar:socket-ticket:signing-key:v1")
    .digest();
}

export function issueSocketTicket({ userId, accessExpiresAt }, accessSecret) {
  const now = Math.floor(Date.now() / 1000);
  if (!/^[a-f0-9]{24}$/i.test(String(userId)) ||
      !Number.isSafeInteger(accessExpiresAt) ||
      accessExpiresAt <= now || accessExpiresAt > now + MAX_LEASE_SECONDS + 5) {
    throw new Error("Invalid session for socket ticket.");
  }
  const ttl = Math.min(HANDSHAKE_TTL_SECONDS, accessExpiresAt - now);
  return jwt.sign(
    { purpose: PURPOSE, sessionExp: accessExpiresAt },
    socketSigningKey(accessSecret),
    {
      algorithm: "HS256",
      subject: String(userId),
      issuer: ISSUER,
      audience: AUDIENCE,
      jwtid: crypto.randomUUID(),
      expiresIn: ttl,
    }
  );
}

export function verifySocketTicket(ticket, accessSecret) {
  if (typeof ticket !== "string" || !ticket || ticket.length > 2048) {
    throw new Error("Invalid socket ticket.");
  }
  const claims = jwt.verify(ticket, socketSigningKey(accessSecret), {
    algorithms: ["HS256"],
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims !== "object" || claims.purpose !== PURPOSE ||
      !/^[a-f0-9]{24}$/i.test(String(claims.sub)) ||
      !Number.isSafeInteger(claims.exp) ||
      !Number.isSafeInteger(claims.iat) ||
      claims.iat > now + 5 || claims.exp - claims.iat > HANDSHAKE_TTL_SECONDS ||
      !Number.isSafeInteger(claims.sessionExp) ||
      claims.sessionExp <= now ||
      claims.exp > claims.sessionExp ||
      claims.sessionExp > claims.iat + MAX_LEASE_SECONDS + 5) {
    throw new Error("Invalid socket ticket claims.");
  }

  // The ticket has a brief handshake window, but the established connection
  // may live only until the underlying access session expires.
  return { userId: claims.sub, exp: claims.sessionExp };
}
