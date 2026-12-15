import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { getPaymentSettings, updatePaymentSettings, createBookingCheckoutOrder, verifyBookingCheckoutPayment, handleRazorpayWebhook, createPaymentOrder, verifyPayment, markCashCollected, getAdminPayments, adminSettleCash } from "../controllers/paymentController.js";
const router = express.Router();
// Log only the HTTP outcome; never log payment payloads, signatures or secrets.
function logWebhookOutcome(_req, res, next) {
  res.once("finish", () => {
    console.info(`[Razorpay webhook] POST /api/payments/webhook status=${res.statusCode}`);
  });
  next();
}

router.post("/webhook", logWebhookOutcome, handleRazorpayWebhook);
router.get("/settings", getPaymentSettings);
router.patch("/settings", protect, authorizeRoles("admin"), updatePaymentSettings);
router.get("/admin/records", protect, authorizeRoles("admin"), getAdminPayments);
router.post("/checkout/order", protect, authorizeRoles("customer"), createBookingCheckoutOrder);
router.post("/checkout/verify", protect, authorizeRoles("customer"), verifyBookingCheckoutPayment);
router.patch("/admin/:bookingId/settle-cash", protect, authorizeRoles("admin"), adminSettleCash);
router.post("/:bookingId/order", protect, authorizeRoles("customer"), createPaymentOrder);
router.post("/:bookingId/verify", protect, authorizeRoles("customer"), verifyPayment);
router.patch("/:bookingId/cash-collected", protect, authorizeRoles("driver"), markCashCollected);
export default router;
