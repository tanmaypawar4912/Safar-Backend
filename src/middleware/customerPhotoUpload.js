import multer from "multer";

const allowed = new Set(["image/jpeg", "image/png", "image/webp"]);

const parsePhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 0, parts: 1 },
  fileFilter(_req, file, callback) {
    if (!allowed.has(file.mimetype)) {
      return callback(new Error("Choose a JPG, PNG or WEBP image."));
    }
    callback(null, true);
  },
}).single("file");

export function receiveCustomerPhoto(req, res, next) {
  parsePhoto(req, res, (error) => {
    if (!error) return next();
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      message: tooLarge
        ? "Your image must be 8 MB or smaller."
        : "Upload one valid JPG, PNG or WEBP image.",
    });
  });
}
