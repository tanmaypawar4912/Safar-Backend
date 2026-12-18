import { canResumePayment, customerSpending } from "../services/customerSpending.js";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";

import Booking from "../models/Booking.js";
import OperationalSetting from "../models/OperationalSetting.js";
import DriverProfile from "../models/DriverProfile.js";
import DriverActivity from "../models/DriverActivity.js";
import VehicleCommissionRule from "../models/VehicleCommissionRule.js";

import { calculateFareEstimate } from "../services/fareService.js";
import { calculateCommissionAmounts } from "../services/commissionCalculationService.js";
import { reconcileBookingLedger } from "../services/financialLedgerService.js";

import {
  dispatchBooking,
  wakeDispatchForAvailableDrivers,
  driverIsDispatchEligible,
  profilesAreDispatchEligible,
} from "../services/dispatchService.js";

import {
  emitDriverDispatchOfferClosed,
  emitDriverDispatchJobUpdated,
} from "../services/dispatchRealtime.js";

import {
  notifyAdminsNewBooking,
  notifyBookingStatusToCustomer,
} from "../services/bookingNotificationService.js";

const validStatuses = [
  "pending",
  "assigned",
  "accepted",
  "arriving_at_pickup",
  "arrived_at_pickup",
  "picked_up",
  "in_transit",
  "arrived_at_drop",
  "delivered",
  "cancelled",
];

const nextDriverStatus = {
  accepted: "arriving_at_pickup",
  arriving_at_pickup: "arrived_at_pickup",
  arrived_at_pickup: "picked_up",
  picked_up: "in_transit",
  in_transit: "arrived_at_drop",
  arrived_at_drop: "delivered",
};

function createHttpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function buildDeliveryFinancialSnapshot(booking, calculatedAt = new Date()) {
  const commissionRateBps = booking.commissionSnapshot?.commissionRateBps;

  // Bookings created before Sprint 2 deliberately remain historical/legacy.
  if (!Number.isInteger(commissionRateBps)) {
    return {
      calculationStatus: "legacy",
      currency: "INR",
      calculatedAt,
      reviewReason: "Booking predates vehicle commission snapshots.",
    };
  }

  const payableAmount = booking.fare?.finalFare ?? booking.fare?.estimatedFare;

  try {
    const amounts = calculateCommissionAmounts({
      amountRupees: payableAmount,
      commissionRateBps,
    });

    return {
      calculationStatus: "finalized",
      currency: "INR",
      ...amounts,
      calculatedAt,
    };
  } catch (error) {
    // Do not prevent a real delivery from being completed because a financial
    // snapshot needs investigation. Mark it clearly so settlement excludes it.
    console.error(
      `Commission calculation requires review for booking ${booking.bookingCode || booking._id}:`,
      error.message
    );

    return {
      calculationStatus: "review_required",
      currency: "INR",
      commissionRateBps,
      calculatedAt,
      reviewReason: "Invalid booking amount or commission snapshot; admin review required.",
    };
  }
}

function generateBookingCode() {
  const suffix = randomBytes(4).toString("hex").toUpperCase();
  return `LG-${Date.now().toString(36).toUpperCase()}-${suffix}`;
}

/**
 * Create the real booking only after the checkout controller has verified a
 * captured Razorpay payment with the gateway. checkoutIntentId is unique on
 * Booking so retries/replayed callbacks cannot create duplicate orders.
 */
export async function createBookingFromPaidCheckout(checkout, paymentDetails) {
  const existing = await Booking.findOne({ checkoutIntentId: checkout._id });
  if (existing) {
    return { booking: existing, created: false };
  }

  const draft = checkout.bookingDraft;
  const estimate = checkout.quoteSnapshot;
  const now = new Date();
  let booking;

  try {
    booking = await Booking.create({
      checkoutIntentId: checkout._id,
      bookingCode: generateBookingCode(),
      customer: checkout.customer,
      vehicle: estimate.vehicle.id,
      pickup: estimate.route.pickup,
      drop: estimate.route.drop,
      package: {
        description: draft.packageDescription,
        weightKg: estimate.package.weightKg,
        specialInstructions: draft.specialInstructions || "",
      },
      route: {
        distanceMeters: estimate.route.distanceMeters,
        distanceKm: estimate.route.distanceKm,
        durationSeconds: estimate.route.durationSeconds,
        durationMinutes: estimate.route.durationMinutes,
      },
      fare: estimate.fare,
      commissionSnapshot: checkout.commissionSnapshot,
      status: "pending",
      paymentMethod: "online",
      paymentStatus: "paid",
      payment: {
        gatewayOrderId: checkout.razorpayOrderId,
        gatewayPaymentId: paymentDetails.paymentId,
        amount: checkout.amountPaise / 100,
        currency: "INR",
        signatureVerified: true,
        initiatedAt: checkout.createdAt || now,
        paidAt: paymentDetails.paidAt || now,
      },
      dispatch: { mode: "automatic", status: "searching", offers: [] },
      statusHistory: [{
        status: "pending",
        changedBy: checkout.customer,
        note: "Booking placed after successful online payment verification.",
        createdAt: now,
      }],
    });
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await Booking.findOne({ checkoutIntentId: checkout._id });
      if (duplicate) return { booking: duplicate, created: false };
    }
    throw error;
  }

  void logBookingActivity({
    actor: checkout.customer,
    booking,
    action: "booking_created_after_online_payment",
    message: `Customer placed booking ${booking.bookingCode} after verified online payment`,
    metadata: {
      paymentMethod: "online",
      paymentStatus: "paid",
      gatewayOrderId: checkout.razorpayOrderId,
      gatewayPaymentId: paymentDetails.paymentId,
      amountPaise: checkout.amountPaise,
      commissionRateBps: checkout.commissionSnapshot.commissionRateBps,
    },
  });

  void notifyAdminsNewBooking(booking._id);
  void notifyBookingStatusToCustomer(
    booking._id,
    "pending",
    "Your online payment was verified and your booking has been placed. Automatic driver dispatch has started."
  );
  void dispatchBooking(booking._id);

  const populated = await Booking.findById(booking._id)
    .populate("vehicle", "name slug capacityKg")
    .lean();

  return { booking: populated || booking.toObject(), created: true };
}

async function logDriverActivity({
  driver,
  driverProfile = null,
  actor = driver,
  action,
  message,
  metadata = {},
}) {
  try {
    await DriverActivity.create({
      driver,
      driverProfile,
      actor,
      action,
      message,
      metadata,
    });
  } catch (error) {
    console.error("Driver activity log failed:", error.message);
  }
}

async function hasRequiredDriverDocumentsAndPhotos(profile) {
  return driverIsDispatchEligible(profile);
}

async function logBookingActivity({
  actor,
  booking,
  action,
  message,
  metadata = {},
}) {
  try {
    await DriverActivity.create({
      driver: null,
      driverProfile: null,
      actor,
      action,
      message,
      metadata: {
        bookingId: booking._id,
        bookingCode: booking.bookingCode,
        ...metadata,
      },
    });
  } catch (error) {
    console.error("Booking activity log failed:", error.message);
  }
}

// CUSTOMER: Create booking, validate COD distance and start dispatch.
export const createBooking = async (req, res) => {
  try {
    // The backend calculates the fare; client-supplied fare is not trusted.
    const estimate = await calculateFareEstimate(req.body);

    const paymentMethod =
      req.body.paymentMethod === "online"
        ? "online"
        : "cash_on_delivery";

    if (paymentMethod === "online") {
      throw createHttpError(
        "Online bookings must be paid and verified before the booking is placed. Use the secure online checkout.",
        409
      );
    }

    if (paymentMethod === "cash_on_delivery") {
      const setting = await OperationalSetting.findOne({
        key: "default",
      }).lean();

      const configuredCodKm = Number(
        setting?.codMaxDistanceKm ??
        process.env.COD_MAX_DISTANCE_KM ??
        25
      );
      const maxCodKm = Number.isFinite(configuredCodKm) && configuredCodKm >= 0
        ? configuredCodKm
        : 25;

      if (estimate.route.distanceKm > maxCodKm) {
        throw createHttpError(
          `Cash on delivery is available only for routes up to ${maxCodKm} km. Choose online payment for this trip.`,
          400
        );
      }
    }

    // Freeze the vehicle commission rule for this booking. A missing rule is
    // treated as a configuration problem rather than silently using a rate
    // that may differ from the administrator's intended vehicle policy.
    const commissionRule = await VehicleCommissionRule.findOne({
      vehicle: estimate.vehicle.id,
    })
      .select("_id commissionRateBps updatedAt")
      .lean();

    if (
      !commissionRule ||
      !Number.isInteger(commissionRule.commissionRateBps) ||
      commissionRule.commissionRateBps < 0 ||
      commissionRule.commissionRateBps > 5000
    ) {
      throw createHttpError(
        "Commission settings are not configured for this vehicle. Please contact support before placing the booking.",
        503
      );
    }

    const booking = await Booking.create({
      bookingCode: generateBookingCode(),
      customer: req.user.userId,
      vehicle: estimate.vehicle.id,

      pickup: estimate.route.pickup,
      drop: estimate.route.drop,

      package: {
        description: req.body.packageDescription,
        weightKg: estimate.package.weightKg,
        specialInstructions: req.body.specialInstructions || "",
      },

      route: {
        distanceMeters: estimate.route.distanceMeters,
        distanceKm: estimate.route.distanceKm,
        durationSeconds: estimate.route.durationSeconds,
        durationMinutes: estimate.route.durationMinutes,
      },

      fare: estimate.fare,
      commissionSnapshot: {
        ruleId: commissionRule._id,
        vehicleName: estimate.vehicle.name,
        commissionRateBps: commissionRule.commissionRateBps,
        ruleUpdatedAt: commissionRule.updatedAt || null,
        capturedAt: new Date(),
      },
      status: "pending",

      paymentMethod,
      paymentStatus: "unpaid",

      dispatch: {
        mode: "automatic",
        status: "searching",
        offers: [],
      },

      statusHistory: [
        {
          status: "pending",
          changedBy: req.user.userId,
          note: "Booking created by customer",
        },
      ],
    });

    void logBookingActivity({
      actor: req.user.userId,
      booking,
      action: "booking_created",
      message: `Customer placed booking ${booking.bookingCode}`,
      metadata: {
        customerId: String(req.user.userId),
        vehicleId: String(booking.vehicle),
        weightKg: booking.package.weightKg,
        estimatedFare: booking.fare.estimatedFare,
        paymentMethod,
        commissionRateBps: commissionRule.commissionRateBps,
      },
    });

    void notifyAdminsNewBooking(booking._id);

    void notifyBookingStatusToCustomer(
      booking._id,
      "pending",
      "Your booking has been received. Automatic driver dispatch has started."
    );

    void dispatchBooking(booking._id);

    let savedBooking = booking.toObject();

    try {
      savedBooking =
        (await Booking.findById(booking._id)
          .populate("vehicle", "name slug capacityKg")
          .lean()) || savedBooking;
    } catch (enrichmentError) {
      console.error(
        "Could not enrich newly created booking response:",
        enrichmentError.message
      );
    }

    return res.status(201).json({
      success: true,
      message: "Booking created successfully",
      booking: savedBooking,
    });
  } catch (error) {
    console.error("Create booking error:", error.message);

    return res.status(error.statusCode || 500).json({
      success: false,
      message:
        error.statusCode && error.statusCode < 500
          ? error.message
          : "Unable to create booking at this time.",
    });
  }
};

// CUSTOMER: Return only bookings owned by the authenticated customer.
// Supports search, status filtering and pagination.
export const getMyBookings = async (req, res) => {
  try {
    const page = Math.max(
      1,
      Number.parseInt(req.query.page, 10) || 1
    );

    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 10)
    );

    const status =
      typeof req.query.status === "string"
        ? req.query.status
        : "";

    const search =
      typeof req.query.search === "string"
        ? req.query.search.trim().slice(0, 120)
        : "";

    if (status && status !== "active" && !validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking status filter",
      });
    }

    const filter = {
      customer: req.user.userId,
      ...(status ? { status: status === "active" ? { $nin: ["delivered", "cancelled"] } : status } : {}),
    };

    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const phrase = new RegExp(escaped, "i");

      filter.$or = [
        { bookingCode: phrase },
        { "pickup.address": phrase },
        { "drop.address": phrase },
        { "package.description": phrase },
      ];
    }

    const [bookings, total, spending] = await Promise.all([
      Booking.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("vehicle", "name slug capacityKg")
        .lean(),

      Booking.countDocuments(filter),
      req.query.summary === "spending" ? customerSpending(
        Booking.find({ customer: req.user.userId, status: "delivered" })
          .select("status fare.finalFare fare.estimatedFare driver paymentStatus paymentMethod payment")
          .lean().cursor()
      ) : undefined,
    ]);

    return res.status(200).json({
      success: true,
      bookings,
      ...(spending && { spending }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get customer bookings error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve bookings",
    });
  }
};

// ADMIN: Booking queue and dispatch-eligible online drivers.
export const getAdminBookingQueue = async (req, res) => {
  try {
    const requestedStatus =
      typeof req.query.status === "string"
        ? req.query.status
        : "pending";

    if (
      requestedStatus !== "all" &&
      !validStatuses.includes(requestedStatus)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking status filter",
      });
    }

    const limit = Math.min(
      100,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 50)
    );

    const filter =
      requestedStatus === "all"
        ? {}
        : { status: requestedStatus };

    const [bookings, total, profiles] = await Promise.all([
      Booking.find(filter)
        .sort({ createdAt: -1 })
        .limit(limit)
        .populate("customer", "name email phone")
        .populate("driver", "name email phone")
        .populate("vehicle", "name slug capacityKg")
        .lean(),

      Booking.countDocuments(filter),

      DriverProfile.find({
        approvalStatus: "approved",
        availability: "online",
        isActive: true,
        licenseExpiry: { $gt: new Date() },
      })
        .populate({
          path: "user",
          select: "name email phone role isActive",
        })
        .sort({ updatedAt: -1 })
        .lean(),
    ]);

    const driverCandidates = profiles.filter(
      (profile) =>
        profile.user &&
        profile.user.role === "driver" &&
        profile.user.isActive === true
    );

    const driverEligibility =
      await profilesAreDispatchEligible(driverCandidates);

    const availableDrivers = driverCandidates
      .filter((_profile, index) => driverEligibility[index])
      .map((profile) => ({
        profileId: profile._id,
        userId: profile.user._id,
        name: profile.user.name,
        email: profile.user.email,
        phone: profile.user.phone,
        vehicleType: profile.vehicleType,
        vehicleMakeModel: profile.vehicleMakeModel,
        vehicleRegistration: profile.vehicleRegistration,
        vehicleCapacityKg: profile.vehicleCapacityKg,
        availability: profile.availability,
      }));

    return res.status(200).json({
      success: true,
      bookings,
      availableDrivers,
      pagination: {
        total,
        limit,
      },
    });
  } catch (error) {
    console.error("Get admin booking queue error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to load booking queue",
    });
  }
};

// ADMIN: Manually assign an eligible online driver.
export const assignDriver = async (req, res) => {
  let reservedDriverUserId = null;

  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const { driverUserId } = req.body;

    const bookingExists = await Booking.findById(req.params.id)
      .select("_id status driver dispatch.offers")
      .lean();

    if (!bookingExists) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    if (bookingExists.status !== "pending" || bookingExists.driver) {
      return res.status(409).json({
        success: false,
        message: "Only unassigned pending bookings can be assigned",
      });
    }

    const driverProfile = await DriverProfile.findOne({
      user: driverUserId,
      approvalStatus: "approved",
      availability: "online",
      isActive: true,
      licenseExpiry: { $gt: new Date() },
    })
      .populate({ path: "user", select: "role isActive" })
      .lean();

    if (
      !driverProfile ||
      !driverProfile.user ||
      driverProfile.user.role !== "driver" ||
      driverProfile.user.isActive !== true
    ) {
      return res.status(409).json({
        success: false,
        message: "Driver is not eligible or available for assignment",
      });
    }

    if (!(await hasRequiredDriverDocumentsAndPhotos(driverProfile))) {
      return res.status(409).json({
        success: false,
        message:
          "Driver is missing a valid licence/identity/vehicle document or one of the four vehicle photos",
      });
    }

    const bookingDetails = await Booking.findById(req.params.id)
      .select("package vehicle")
      .populate("vehicle", "slug name isActive")
      .lean();

    if (
      !bookingDetails?.vehicle ||
      bookingDetails.vehicle.isActive === false ||
      driverProfile.vehicleType !== bookingDetails.vehicle.slug ||
      driverProfile.vehicleCapacityKg < bookingDetails.package.weightKg
    ) {
      return res.status(409).json({
        success: false,
        message:
          "Driver vehicle category or capacity does not match this booking",
      });
    }

    const reservedProfile = await DriverProfile.findOneAndUpdate(
      {
        user: driverUserId,
        approvalStatus: "approved",
        availability: "online",
        isActive: true,
        licenseExpiry: { $gt: new Date() },
      },
      { $set: { availability: "busy" } },
      { returnDocument: "after", runValidators: true }
    );

    if (!reservedProfile) {
      return res.status(409).json({
        success: false,
        message: "Driver is no longer available",
      });
    }

    reservedDriverUserId = driverUserId;

    const assignedBooking = await Booking.findOneAndUpdate(
      {
        _id: req.params.id,
        status: "pending",
        driver: null,
      },
      {
        $set: {
          driver: driverUserId,
          status: "assigned",
          "dispatch.mode": "manual",
          "dispatch.status": "offering",
          "dispatch.offers.$[offer].status": "lost",
          "dispatch.offers.$[offer].respondedAt": new Date(),
        },
        $push: {
          statusHistory: {
            status: "assigned",
            changedBy: req.user.userId,
            note: "Driver assigned by admin",
          },
        },
      },
      {
        returnDocument: "after",
        runValidators: true,
        arrayFilters: [{ "offer.status": "offered" }],
      }
    ).lean();

    if (!assignedBooking) {
      await DriverProfile.updateOne(
        { user: driverUserId, availability: "busy" },
        { $set: { availability: "online" } }
      );

      reservedDriverUserId = null;

      return res.status(409).json({
        success: false,
        message: "Booking changed before assignment. Refresh the queue.",
      });
    }

    reservedDriverUserId = null;

    const displacedOfferDriverIds = (bookingExists.dispatch?.offers || [])
      .filter((offer) => offer.status === "offered")
      .map((offer) => offer.driver);
    emitDriverDispatchOfferClosed(
      displacedOfferDriverIds,
      assignedBooking,
      "assigned_by_admin"
    );
    emitDriverDispatchJobUpdated(
      [driverUserId],
      assignedBooking,
      "assigned_by_admin"
    );

    let booking = assignedBooking;

    try {
      booking =
        (await Booking.findById(assignedBooking._id)
          .populate("customer", "name email phone")
          .populate("driver", "name email phone")
          .populate("vehicle", "name slug capacityKg")
          .lean()) || assignedBooking;
    } catch (enrichmentError) {
      console.error(
        "Could not enrich driver assignment response:",
        enrichmentError.message
      );
    }

    void notifyBookingStatusToCustomer(
      booking._id,
      "assigned",
      "A driver has been assigned to your delivery."
    );

    await logDriverActivity({
      driver: driverUserId,
      driverProfile: driverProfile._id,
      actor: req.user.userId,
      action: "job_assigned",
      message: `Admin assigned booking ${booking.bookingCode || booking._id}`,
      metadata: {
        bookingId: booking._id,
        bookingCode: booking.bookingCode,
        status: booking.status,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Driver assigned successfully",
      booking,
    });
  } catch (error) {
    if (reservedDriverUserId) {
      try {
        await DriverProfile.updateOne(
          { user: reservedDriverUserId, availability: "busy" },
          { $set: { availability: "online" } }
        );
      } catch (releaseError) {
        console.error(
          "Could not release reserved driver:",
          releaseError.message
        );
      }
    }

    console.error("Assign driver error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to assign driver",
    });
  }
};


// DRIVER: Return only the authenticated driver's assigned jobs
// and currently valid automatic dispatch offers.
export const getDriverJobs = async (req, res) => {
  try {
    const driverUserId = String(req.user?.userId || "");

    if (!driverUserId || !mongoose.isValidObjectId(driverUserId)) {
      return res.status(401).json({
        success: false,
        message: "Valid authenticated driver session is required.",
      });
    }

    const now = new Date();

    const [jobs, profile] = await Promise.all([
      Booking.find({
        driver: new mongoose.Types.ObjectId(driverUserId),
      })
        .sort({ updatedAt: -1, createdAt: -1 })
        .limit(100)
        .populate("customer", "name phone")
        .populate("vehicle", "name capacityKg slug")
        .lean(),

      DriverProfile.findOne({
        user: driverUserId,
      })
        .select("availability approvalStatus isActive")
        .lean(),
    ]);

    let offers = [];

    // Only an eligible online driver can receive active offers.
    if (
      profile &&
      profile.availability === "online" &&
      profile.approvalStatus === "approved" &&
      profile.isActive === true
    ) {
      offers = await Booking.find({
        status: "pending",
        driver: null,
        "dispatch.offers": {
          $elemMatch: {
            driver: new mongoose.Types.ObjectId(driverUserId),
            status: "offered",
            expiresAt: { $gt: now },
          },
        },
      })
        .sort({ createdAt: 1 })
        .limit(25)
        .populate("customer", "name phone")
        .populate("vehicle", "name capacityKg slug")
        .lean();

      // Expose only this authenticated driver's offer.
      offers = offers.map((booking) => ({
        ...booking,
        dispatch: {
          ...booking.dispatch,
          offers: (booking.dispatch?.offers || []).filter(
            (offer) =>
              String(offer.driver) === driverUserId &&
              offer.status === "offered" &&
              new Date(offer.expiresAt) > now
          ),
        },
      }));
    }

    return res.status(200).json({
      success: true,

      // Derived exclusively from the authenticated backend session.
      driverUserId,

      count: jobs.length,
      jobs,
      offers,
    });
  } catch (error) {
    console.error("Get driver jobs error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to load driver jobs.",
    });
  }
};


// DRIVER: Accept/reject a live automatic offer or a legacy admin assignment.
export const respondToBooking = async (req, res) => {
  let reservedProfileUserId = null;

  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const { action, rejectionReason = "" } = req.body;
    const driverUserId = req.user.userId;
    const now = new Date();

    const offerBooking = await Booking.findOne({
      _id: req.params.id,
      status: "pending",
      driver: null,
      "dispatch.offers": {
        $elemMatch: {
          driver: driverUserId,
          status: "offered",
          expiresAt: { $gt: now },
        },
      },
    })
      .select("_id bookingCode status driver dispatch")
      .lean();

    if (offerBooking) {
      const profile = await DriverProfile.findOne({ user: driverUserId })
        .select(
          "user _id approvalStatus availability isActive licenseExpiry documents vehiclePhotos registeredVehicles"
        )
        .lean();

      if (action === "reject") {
        const rejected = await Booking.findOneAndUpdate(
          {
            _id: req.params.id,
            status: "pending",
            driver: null,
            "dispatch.offers": {
              $elemMatch: {
                driver: driverUserId,
                status: "offered",
                expiresAt: { $gt: now },
              },
            },
          },
          {
            $set: {
              "dispatch.offers.$.status": "rejected",
              "dispatch.offers.$.respondedAt": now,
              "dispatch.offers.$.rejectionReason": rejectionReason,
            },
            $push: {
              statusHistory: {
                status: "pending",
                changedBy: driverUserId,
                note: `Driver declined automatic offer: ${rejectionReason}`,
              },
            },
          },
          { returnDocument: "after", runValidators: true }
        ).lean();

        if (!rejected) {
          return res.status(409).json({
            success: false,
            message: "This offer is no longer available. Refresh your jobs.",
          });
        }

        await logDriverActivity({
          driver: driverUserId,
          driverProfile: profile?._id || null,
          action: "job_offer_rejected",
          message: `Driver declined automatic offer for booking ${rejected.bookingCode}`,
          metadata: {
            bookingId: rejected._id,
            bookingCode: rejected.bookingCode,
            rejectionReason,
          },
        });

        void dispatchBooking(rejected._id);

        return res.status(200).json({
          success: true,
          message:
            "Offer declined. The job remains available to other drivers or will be redispatched.",
          booking: rejected,
        });
      }

      if (
        !profile ||
        profile.approvalStatus !== "approved" ||
        profile.availability !== "online" ||
        !profile.isActive ||
        new Date(profile.licenseExpiry) <= now ||
        !(await driverIsDispatchEligible(profile))
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Your driver profile, online status, documents or vehicle photos no longer meet the requirements for accepting this job.",
        });
      }

      const reservedProfile = await DriverProfile.findOneAndUpdate(
        {
          user: driverUserId,
          approvalStatus: "approved",
          availability: "online",
          isActive: true,
          licenseExpiry: { $gt: now },
        },
        { $set: { availability: "busy" } },
        { returnDocument: "after", runValidators: true }
      );

      if (!reservedProfile) {
        return res.status(409).json({
          success: false,
          message:
            "You are no longer available to accept this job. Refresh your jobs.",
        });
      }

      reservedProfileUserId = driverUserId;

      const accepted = await Booking.findOneAndUpdate(
        {
          _id: req.params.id,
          status: "pending",
          driver: null,
          "dispatch.offers": {
            $elemMatch: {
              driver: driverUserId,
              status: "offered",
              expiresAt: { $gt: now },
            },
          },
        },
        {
          $set: {
            driver: driverUserId,
            status: "accepted",
            "dispatch.status": "accepted",
            "dispatch.offers.$[winner].status": "accepted",
            "dispatch.offers.$[winner].respondedAt": now,
          },
          $push: {
            statusHistory: {
              $each: [
                {
                  status: "assigned",
                  changedBy: driverUserId,
                  note: "Booking claimed through automatic driver dispatch",
                },
                {
                  status: "accepted",
                  changedBy: driverUserId,
                  note: "Driver accepted the automatic dispatch offer",
                },
              ],
            },
          },
        },
        {
          returnDocument: "after",
          runValidators: true,
          arrayFilters: [
            {
              "winner.driver": new mongoose.Types.ObjectId(driverUserId),
              "winner.status": "offered",
              "winner.expiresAt": { $gt: now },
            },
          ],
        }
      ).lean();

      if (!accepted) {
        await DriverProfile.updateOne(
          { user: driverUserId, availability: "busy" },
          { $set: { availability: "online" } }
        );

        reservedProfileUserId = null;

        return res.status(409).json({
          success: false,
          message:
            "Another driver accepted this job, or the offer expired. It is no longer available.",
        });
      }

      reservedProfileUserId = null;

      const competingOffers = (accepted.dispatch?.offers || []).filter(
        (offer) =>
          offer.status === "offered" &&
          String(offer.driver) !== String(driverUserId)
      );

      emitDriverDispatchOfferClosed(
        competingOffers.map((offer) => offer.driver),
        accepted,
        "accepted_by_another_driver"
      );

      try {
        await Booking.updateOne(
          { _id: accepted._id },
          {
            $set: {
              "dispatch.offers.$[other].status": "lost",
              "dispatch.offers.$[other].respondedAt": now,
            },
          },
          {
            arrayFilters: [
              {
                "other.driver": {
                  $ne: new mongoose.Types.ObjectId(driverUserId),
                },
                "other.status": "offered",
              },
            ],
          }
        );
      } catch (cleanupError) {
        console.error(
          "Could not mark competing dispatch offers lost:",
          cleanupError.message
        );
      }

      await Promise.all(
        competingOffers.map((offer) =>
          logDriverActivity({
            driver: offer.driver,
            actor: driverUserId,
            driverProfile: null,
            action: "job_offer_lost",
            message: `Automatic dispatch offer became unavailable after another driver accepted booking ${accepted.bookingCode}`,
            metadata: {
              bookingId: accepted._id,
              bookingCode: accepted.bookingCode,
              winnerDriverId: String(driverUserId),
            },
          })
        )
      );

      await logDriverActivity({
        driver: driverUserId,
        driverProfile: reservedProfile._id,
        action: "job_accepted",
        message: `Driver accepted booking ${accepted.bookingCode}`,
        metadata: {
          bookingId: accepted._id,
          bookingCode: accepted.bookingCode,
          status: accepted.status,
          dispatchMode: "automatic",
        },
      });

      void notifyBookingStatusToCustomer(
        accepted._id,
        "accepted",
        "A driver has accepted your delivery booking."
      );

      return res.status(200).json({
        success: true,
        message:
          "Job accepted successfully. Other driver offers are now unavailable.",
        booking: accepted,
      });
    }

    const profile = await DriverProfile.findOne({
      user: driverUserId,
      approvalStatus: "approved",
      isActive: true,
    }).lean();

    if (!profile) {
      return res.status(403).json({
        success: false,
        message: "An approved active driver profile is required",
      });
    }

    const currentBooking = await Booking.findOne({
      _id: req.params.id,
      driver: driverUserId,
      status: "assigned",
    })
      .select("_id bookingCode status")
      .lean();

    if (!currentBooking) {
      return res.status(409).json({
        success: false,
        message: "This job is no longer assigned/offered to you",
      });
    }

    const accepting = action === "accept";

    const update = accepting
      ? {
        $set: { status: "accepted" },
        $push: {
          statusHistory: {
            status: "accepted",
            changedBy: driverUserId,
            note: "Driver accepted the assigned job",
          },
        },
      }
      : {
        $set: {
          status: "pending",
          driver: null,
          "dispatch.mode": "automatic",
          "dispatch.status": "searching",
          "dispatch.nextAttemptAt": now,
          "dispatch.offers.$[offer].status": "lost",
          "dispatch.offers.$[offer].respondedAt": now,
        },
        $push: {
          statusHistory: {
            status: "pending",
            changedBy: driverUserId,
            note: `Driver rejected assignment: ${rejectionReason}`,
          },
        },
      };

    const booking = await Booking.findOneAndUpdate(
      {
        _id: req.params.id,
        driver: driverUserId,
        status: "assigned",
      },
      update,
      {
        returnDocument: "after",
        runValidators: true,
        ...(accepting
          ? {}
          : { arrayFilters: [{ "offer.status": "offered" }] }),
      }
    ).lean();

    if (!booking) {
      return res.status(409).json({
        success: false,
        message: "The job changed. Refresh your jobs list.",
      });
    }

    if (!accepting) {
      await DriverProfile.updateOne(
        { user: driverUserId, availability: "busy" },
        { $set: { availability: "online" } }
      );

      void dispatchBooking(booking._id);
    } else {
      void notifyBookingStatusToCustomer(
        booking._id,
        "accepted",
        "A driver has accepted your delivery booking."
      );
    }

    await logDriverActivity({
      driver: driverUserId,
      driverProfile: profile._id,
      action: accepting ? "job_accepted" : "job_rejected",
      message: accepting
        ? `Driver accepted booking ${booking.bookingCode || booking._id}`
        : `Driver rejected assignment for booking ${booking.bookingCode || booking._id}`,
      metadata: {
        bookingId: booking._id,
        bookingCode: booking.bookingCode,
        status: booking.status,
        rejectionReason: accepting ? "" : rejectionReason,
      },
    });

    return res.status(200).json({
      success: true,
      message: accepting
        ? "Job accepted successfully"
        : "Job declined and returned to automatic dispatch",
      booking,
    });
  } catch (error) {
    if (reservedProfileUserId) {
      await DriverProfile.updateOne(
        { user: reservedProfileUserId, availability: "busy" },
        { $set: { availability: "online" } }
      ).catch((releaseError) => {
        console.error(
          "Could not release reserved driver:",
          releaseError.message
        );
      });
    }

    console.error("Respond to booking error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to respond to this job",
    });
  }
};

// DRIVER: Advance through the allowed delivery-status sequence.
export const updateDriverBookingStatus = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const currentBooking = await Booking.findOne({
      _id: req.params.id,
      driver: req.user.userId,
    })
      .select("_id bookingCode status customer driver vehicle paymentMethod paymentStatus payment fare.finalFare fare.estimatedFare commissionSnapshot financialSnapshot updatedAt createdAt")
      .lean();

    if (!currentBooking) {
      return res.status(404).json({
        success: false,
        message: "Assigned booking not found",
      });
    }

    // A retry after the booking was already marked delivered can safely repair
    // any ledger rows that may have failed during the original request.
    if (currentBooking.status === "delivered" && req.body.status === "delivered") {
      const reconciliation = await reconcileBookingLedger(
        currentBooking,
        req.user.userId
      );
      return res.status(200).json({
        success: true,
        alreadyDelivered: true,
        message: "Delivery is already complete. Financial ledger is synchronized.",
        financialLedger: reconciliation,
      });
    }

    const expectedNext = nextDriverStatus[currentBooking.status];

    if (!expectedNext || req.body.status !== expectedNext) {
      return res.status(409).json({
        success: false,
        message: expectedNext
          ? `Next valid status is ${expectedNext}`
          : "This booking cannot advance to another delivery status",
        currentStatus: currentBooking.status,
        expectedNextStatus: expectedNext || null,
      });
    }

    const statusUpdate = {
      $set: { status: expectedNext },
      $push: {
          statusHistory: {
            status: expectedNext,
            changedBy: req.user.userId,
            note: `Driver updated delivery status to ${expectedNext}`,
          },
        },
    };

    if (
      expectedNext === "delivered" &&
      !currentBooking.financialSnapshot
    ) {
      statusUpdate.$set.financialSnapshot = buildDeliveryFinancialSnapshot(
        currentBooking,
        new Date()
      );
    }

    const booking = await Booking.findOneAndUpdate(
      {
        _id: req.params.id,
        driver: req.user.userId,
        status: currentBooking.status,
      },
      statusUpdate,
      { returnDocument: "after", runValidators: true }
    ).lean();

    if (!booking) {
      return res.status(409).json({
        success: false,
        message: "Booking changed concurrently. Refresh and try again.",
      });
    }

    let financialLedger = { status: "not_applicable" };
    if (expectedNext === "delivered") {
      const availabilityRelease = await DriverProfile.updateOne(
        { user: req.user.userId, availability: "busy" },
        { $set: { availability: "online" } }
      );
      if (availabilityRelease.modifiedCount > 0) {
        void wakeDispatchForAvailableDrivers();
      }

      try {
        financialLedger = await reconcileBookingLedger(
          booking,
          req.user.userId
        );
      } catch (ledgerError) {
        // Delivery completion must not be rolled back because a secondary
        // ledger write failed. The driver's delivered-status retry or the
        // admin reconciliation endpoint can safely complete missing rows.
        financialLedger = { status: "pending_reconciliation" };
        console.error(
          `Financial ledger sync pending for ${booking.bookingCode || booking._id}:`,
          ledgerError.message
        );
      }
    }

    const driverProfile = await DriverProfile.findOne({
      user: req.user.userId,
    })
      .select("_id")
      .lean();

    void notifyBookingStatusToCustomer(
      booking._id,
      expectedNext,
      expectedNext === "delivered"
        ? "Your delivery has been marked complete."
        : "The driver updated your delivery progress."
    );

    await logDriverActivity({
      driver: req.user.userId,
      driverProfile: driverProfile?._id || null,
      action:
        expectedNext === "delivered"
          ? "job_delivered"
          : "job_status_updated",
      message: `Driver updated booking ${booking.bookingCode || booking._id} to ${expectedNext}`,
      metadata: {
        bookingId: booking._id,
        bookingCode: booking.bookingCode,
        status: expectedNext,
      },
    });

    return res.status(200).json({
      success: true,
      message: `Delivery status updated to ${expectedNext}`,
      booking,
      ...(expectedNext === "delivered" ? { financialLedger } : {}),
    });
  } catch (error) {
    console.error("Update delivery status error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to update delivery status",
    });
  }
};

// CUSTOMER: Cancel only before a driver accepts and only when payment
// has not been recorded as paid or is still in progress.
export const cancelCustomerBooking = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const cancellationReason =
      typeof req.body?.cancellationReason === "string"
        ? req.body.cancellationReason.trim().slice(0, 500)
        : "";

    const existing = await Booking.findOne({
      _id: req.params.id,
      customer: req.user.userId,
    })
      .select("_id bookingCode status driver paymentStatus")
      .lean();

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    if (!["pending", "assigned"].includes(existing.status)) {
      return res.status(409).json({
        success: false,
        message:
          "This booking can only be cancelled before a driver accepts it. Please contact support if you need help with an accepted or in-progress delivery.",
        currentStatus: existing.status,
      });
    }

    if (!["unpaid", "failed"].includes(existing.paymentStatus)) {
      return res.status(409).json({
        success: false,
        message:
          "This booking has a payment in progress or already recorded. Please contact support so payment can be checked safely.",
        paymentStatus: existing.paymentStatus,
      });
    }

    const now = new Date();
    const reason = cancellationReason || "Cancelled by customer";

    const booking = await Booking.findOneAndUpdate(
      {
        _id: req.params.id,
        customer: req.user.userId,
        status: { $in: ["pending", "assigned"] },
        paymentStatus: { $in: ["unpaid", "failed"] },
      },
      {
        $set: {
          status: "cancelled",
          cancelledAt: now,
          cancellationReason: reason,
        },
        $push: {
          statusHistory: {
            status: "cancelled",
            changedBy: req.user.userId,
            note: `Customer cancelled booking: ${reason}`.slice(0, 300),
            createdAt: now,
          },
        },
      },
      { returnDocument: "after", runValidators: true }
    ).lean();

    if (!booking) {
      return res.status(409).json({
        success: false,
        message:
          "This booking changed while you were cancelling it. Refresh the page and check the latest status.",
      });
    }

    const cancelledOfferDriverIds = (booking.dispatch?.offers || [])
      .filter((offer) => offer.status === "offered")
      .map((offer) => offer.driver);

    try {
      await Booking.updateOne(
        { _id: booking._id, status: "cancelled" },
        {
          $set: {
            "dispatch.status": "cancelled",
            "dispatch.nextAttemptAt": null,
            "dispatch.lockedAt": null,
          },
        },
        { runValidators: true }
      );

      await Booking.updateOne(
        {
          _id: booking._id,
          status: "cancelled",
          "dispatch.offers.0": { $exists: true },
        },
        {
          $set: {
            "dispatch.offers.$[offered].status": "lost",
            "dispatch.offers.$[offered].respondedAt": now,
          },
        },
        {
          arrayFilters: [{ "offered.status": "offered" }],
        }
      );
    } catch (cleanupError) {
      console.error(
        "Could not clean up cancelled booking dispatch state:",
        cleanupError.message
      );
    }

    emitDriverDispatchOfferClosed(
      cancelledOfferDriverIds,
      booking,
      "cancelled_by_customer"
    );

    if (booking.driver) {
      try {
        await DriverProfile.updateOne(
          { user: booking.driver, availability: "busy" },
          { $set: { availability: "online" } }
        );
      } catch (releaseError) {
        console.error(
          "Could not release driver after customer cancellation:",
          releaseError.message
        );
      }
    }

    void logBookingActivity({
      actor: req.user.userId,
      booking,
      action: "booking_cancelled_by_customer",
      message: `Customer cancelled booking ${booking.bookingCode}`,
      metadata: { cancellationReason: reason },
    });

    void notifyBookingStatusToCustomer(
      booking._id,
      "cancelled",
      "Your booking was cancelled before driver acceptance."
    );

    let updatedBooking = booking;

    try {
      updatedBooking =
        (await Booking.findById(booking._id)
          .populate("vehicle", "name slug capacityKg")
          .populate("customer", "name email phone")
          .populate("driver", "name phone")
          .populate("statusHistory.changedBy", "name role")
          .lean()) || booking;
    } catch (enrichmentError) {
      console.error(
        "Could not enrich cancellation response:",
        enrichmentError.message
      );
    }

    return res.status(200).json({
      success: true,
      message: "Your booking has been cancelled.",
      booking: updatedBooking,
    });
  } catch (error) {
    console.error("Cancel customer booking error:", error.message);

    return res.status(500).json({
      success: false,
      message:
        "Unable to cancel this booking right now. Refresh the page and try again.",
    });
  }
};
// CUSTOMER / ASSIGNED DRIVER / ADMIN: Authorized booking details.
export const getBookingById = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    const booking = await Booking.findById(req.params.id)
      .populate("vehicle", "name slug capacityKg")
      .populate("customer", "name email phone")
      .populate("driver", "name phone")
      .lean();

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    // Support the ID formats that may be present in the auth payload.
    const authenticatedUserId = String(
      req.user?.userId ??
      req.user?.id ??
      req.user?._id ??
      ""
    );

    const getReferenceId = (value) => {
      if (value == null) return "";

      if (typeof value === "object") {
        return String(value._id ?? value.id ?? value);
      }

      return String(value);
    };

    const customerId = getReferenceId(booking.customer);
    const driverId = getReferenceId(booking.driver);
    const role = String(req.user?.role ?? "")
      .trim()
      .toLowerCase();

    const isAdmin = role === "admin";
    const isCustomer =
      authenticatedUserId !== "" &&
      customerId === authenticatedUserId;
    const isAssignedDriver =
      authenticatedUserId !== "" &&
      driverId === authenticatedUserId;

    // Keep the ownership restriction; never expose another customer's booking.
    if (!isAdmin && !isCustomer && !isAssignedDriver) {
      return res.status(403).json({
        success: false,
        message: "You cannot access this booking",
      });
    }

    return res.status(200).json({
      success: true,
      booking: isCustomer ? { ...booking, canResumePayment: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) && canResumePayment(booking) } : booking,
    });
  } catch (error) {
    console.error("Get booking error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve booking",
    });
  }
};