import { env } from "../config/env.js";
import { verifyAccessToken } from "../utils/jwt.js";
import { issueSocketTicket } from "../utils/socketTicket.js";

/** Mounted behind protect and the existing request-origin guard. */
export function createSocketTicket(req, res) {
  res.set("Cache-Control", "private, no-store");
  try {
    const decoded = verifyAccessToken(req.cookies?.accessToken);
    if (!req.user?.userId || String(decoded.userId) !== String(req.user.userId)) {
      throw new Error("Session mismatch.");
    }

    const ticket = issueSocketTicket({
      userId: req.user.userId,
      accessExpiresAt: decoded.exp,
    }, env.JWT_ACCESS_SECRET);

    return res.json({ success: true, ticket });
  } catch {
    return res.status(401).json({ success: false, message: "A valid sign-in session is required for live updates." });
  }
}
