import Booking from "../models/Booking.js";
import Review from "../models/Review.js";

const RECENT_DELIVERY_MS = 24 * 60 * 60 * 1000;
let reminderIo = null;

export function registerCustomerReviewSocketServer(io) {
  reminderIo = io || null;
}

/** Private refresh signal only. Eligibility is always checked by the REST API. */
export function emitCustomerReviewReminder(customerId) {
  if (!reminderIo || !/^[a-f\d]{24}$/i.test(String(customerId || ""))) return;
  try {
    reminderIo.to(`customer:${customerId}`).emit("review:delivery-completed");
  } catch (error) {
    console.error("Customer review notification failed:", error.message);
  }
}

/** Read recent deliveries using the actual status transition, not updatedAt. */
export async function getRecentReviewableBookings(
  ownershipFilter,
  { now = Date.now(), bookingsModel = Booking, reviewsModel = Review } = {},
) {
  const since = new Date(now - RECENT_DELIVERY_MS);
  const bookings = await bookingsModel.find({
    $and: [
      ownershipFilter,
      { status: "delivered", statusHistory: { $elemMatch: { status: "delivered", createdAt: { $gte: since } } } },
    ],
  }).select("_id bookingCode statusHistory").lean();

  if (!bookings.length) return [];

  // The review index is unique by booking, including any older legacy review.
  const reviews = await reviewsModel.find({ booking: { $in: bookings.map((booking) => booking._id) } })
    .select("booking").lean();
  const reviewed = new Set(reviews.map((review) => String(review.booking)));

  return bookings
    .filter((booking) => !reviewed.has(String(booking._id)))
    .map((booking) => {
      const deliveredAt = Math.max(...(booking.statusHistory || [])
        .filter((entry) => entry.status === "delivered")
        .map((entry) => new Date(entry.createdAt).getTime())
        .filter(Number.isFinite));
      return { bookingId: String(booking._id), bookingCode: booking.bookingCode, deliveredAt };
    })
    .filter((booking) => Number.isFinite(booking.deliveredAt) && booking.deliveredAt >= since.getTime())
    .sort((a, b) => b.deliveredAt - a.deliveredAt);
}
