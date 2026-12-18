import { createHash } from "node:crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

const WINDOW_MS = 15 * 60 * 1000;

// Only use Express's resolved IP, with the deployment's explicit trust-proxy
// policy. Never trust a client-supplied forwarded header directly.
// Group IPv6 addresses into a subnet to prevent simple address rotation.
const networkKey = (req) => ipKeyGenerator(req.ip);

// Routes run their existing Zod validation before the account limiters.
// Normalize again for stability and avoid storing plaintext email addresses.
const accountKey = (req) =>
  createHash("sha256")
    .update(req.body.email.trim().toLowerCase())
    .digest("hex");

const accountNetworkKey = (req) =>
  `${networkKey(req)}:${accountKey(req)}`;

function limiter({ identifier, limit, keyGenerator, message, failureOnly = false }) {
  return rateLimit({
    identifier,
    windowMs: WINDOW_MS,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator,
    // Only invalid credentials / inactive accounts consume the login failure
    // budgets. Downstream throttles and server outages are not bad passwords.
    ...(failureOnly
      ? {
          skipSuccessfulRequests: true,
          requestWasSuccessful: (_req, res) =>
            res.statusCode !== 401 && res.statusCode !== 403,
        }
      : {}),
    message: {
      success: false,
      code: "AUTH_RATE_LIMITED",
      message,
    },
  });
}

/**
 * Separate login and registration counters; separate email/network and
 * network-wide budgets. The low per-email guard runs first so repeatedly
 * blocked requests do not consume another user's network-wide budget.
 * Memory stores are per process, matching the existing single-instance setup.
 */
export function createCredentialRateLimiters() {
  const login = [
    limiter({
      identifier: "login-email-network",
      limit: 10,
      keyGenerator: accountNetworkKey,
      failureOnly: true,
      message: "Too many failed sign-in attempts for this email on your network. Please wait up to 15 minutes and try again.",
    }),
    limiter({
      identifier: "login-email",
      limit: 30,
      keyGenerator: accountKey,
      failureOnly: true,
      message: "Too many failed sign-in attempts for this email. Please wait up to 15 minutes and try again.",
    }),
    limiter({
      identifier: "login-network",
      limit: 100,
      keyGenerator: networkKey,
      message: "Too many sign-in requests from your network. Please wait up to 15 minutes and try again.",
    }),
  ];

  const register = [
    limiter({
      identifier: "register-email-network",
      limit: 5,
      keyGenerator: accountNetworkKey,
      message: "Too many registration attempts for this email on your network. Please wait up to 15 minutes and try again.",
    }),
    limiter({
      identifier: "register-network",
      limit: 60,
      keyGenerator: networkKey,
      message: "Too many registration requests from your network. Please wait up to 15 minutes and try again.",
    }),
  ];

  return { login, register };
}
