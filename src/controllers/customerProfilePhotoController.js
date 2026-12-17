import { randomUUID } from "node:crypto";
import cloudinary from "../config/cloudinary.js";
import User from "../models/User.js";

function uploadImage(cloud, buffer, publicId) {
  return new Promise((resolve, reject) => {
    const stream = cloud.uploader.upload_stream({
      public_id: publicId,
      resource_type: "image",
      type: "upload",
      overwrite: false,
      format: "jpg",
      transformation: [{ width: 600, height: 600, crop: "limit", quality: "auto:good" }],
    }, (error, result) => error ? reject(error) : resolve(result));
    stream.end(buffer);
  });
}

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

// Only clean up assets previously recorded by this endpoint for this owner.
// Legacy/external photos have no trusted public ID and are detached, not destroyed.
async function cleanUp(cloud, ownerId, publicId) {
  if (typeof publicId !== "string" ||
      !publicId.startsWith(`logigo/customers/${ownerId}/profile-photos/`)) return;

  try {
    await cloud.uploader.destroy(publicId, {
      resource_type: "image", type: "upload", invalidate: true,
    });
  } catch {
    console.warn("Customer profile photo cleanup failed");
  }
}

export function createCustomerPhotoHandlers({ users = User, cloud = cloudinary } = {}) {
  async function uploadCustomerPhoto(req, res) {
    const ownerId = req.user?.userId;
    if (!ownerId || req.user.role !== "customer") {
      return fail(res, 403, "Only customers can update this profile photo.");
    }
    if (!req.file?.buffer) return fail(res, 400, "Please choose an image.");

    const publicId = `logigo/customers/${ownerId}/profile-photos/${randomUUID()}`;
    let cleanupNewPhoto = true;
    try {
      const result = await uploadImage(cloud, req.file.buffer, publicId);
      if (!result?.secure_url?.startsWith("https://") || result.public_id !== publicId) {
        throw new Error("Invalid image upload result");
      }

      // Return the prior document atomically; concurrent updates never delete
      // the new image belonging to a different successful request.
      // If the write outcome is uncertain, retain the image rather than
      // risk deleting a URL that the database may already reference.
      cleanupNewPhoto = false;
      const previous = await users.findOneAndUpdate(
        { _id: ownerId, role: "customer", isActive: true },
        { $set: { profileImage: result.secure_url, customerProfileImagePublicId: publicId } },
        { new: false, runValidators: true }
      ).select("+customerProfileImagePublicId");

      if (!previous) {
        cleanupNewPhoto = true;
        return fail(res, 404, "Customer account was not found.");
      }
      await cleanUp(cloud, ownerId, previous.customerProfileImagePublicId);
      return res.status(200).json({
        success: true,
        message: "Profile photo updated successfully.",
        profileImage: result.secure_url,
      });
    } catch {
      console.error("Customer profile photo upload failed");
      return fail(res, 500, "Unable to upload your photo. Please try again.");
    } finally {
      if (cleanupNewPhoto) await cleanUp(cloud, ownerId, publicId);
    }
  }

  async function removeCustomerPhoto(req, res) {
    const ownerId = req.user?.userId;
    if (!ownerId || req.user.role !== "customer") {
      return fail(res, 403, "Only customers can remove this profile photo.");
    }
    try {
      const previous = await users.findOneAndUpdate(
        { _id: ownerId, role: "customer", isActive: true },
        { $set: { profileImage: null, customerProfileImagePublicId: null } },
        { new: false, runValidators: true }
      ).select("+customerProfileImagePublicId");

      if (!previous) return fail(res, 404, "Customer account was not found.");
      await cleanUp(cloud, ownerId, previous.customerProfileImagePublicId);
      return res.status(200).json({
        success: true, message: "Profile photo removed.", profileImage: null,
      });
    } catch {
      console.error("Customer profile photo removal failed");
      return fail(res, 500, "Unable to remove your photo. Please try again.");
    }
  }
  return { uploadCustomerPhoto, removeCustomerPhoto };
}

export const { uploadCustomerPhoto, removeCustomerPhoto } = createCustomerPhotoHandlers();
