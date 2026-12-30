import AWS from "aws-sdk";
import multer from "multer";
import multerS3 from "multer-s3";
import { v4 as uuidv4 } from "uuid";
import { AWS_BUCKET_NAME } from "../../../config/aws-s3-config.js";
import dotenv from "dotenv";
import { deleteFolderFromS3 } from "./delete.js";

dotenv.config();


AWS.config.update({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION,
});

const S3 = new AWS.S3();

const videoTypes = [
  "video/mp4",
  "video/mpeg",
  "video/quicktime",
  "video/x-msvideo",
  "video/x-flv",
  "video/x-ms-wmv",
  "video/webm",
  "video/x-matroska",
  "video/3gpp",
  "video/3gpp2",
  "video/x-ms-asf",
];
const thumbnailTypes = ["image/png", "image/jpg", "image/jpeg", "image/x-ms-bmp", "image/webp"];

// Per file. The type is what the client declared; the bytes are not inspected.
const maxBytes = Number(process.env.MAX_UPLOAD_BYTES) || 500 * 1024 * 1024;

const isVideo = (mime) => videoTypes.includes(mime);

const fileFilter = (req, file, callback) => {
  if (isVideo(file.mimetype) || thumbnailTypes.includes(file.mimetype)) return callback(null, true);
  callback(Object.assign(new Error(`Unsupported file type ${file.mimetype}`), { status: 415 }));
};

const generateUploadMiddleware = (userId, fileId) => {
  return multer({
    fileFilter,
    limits: { fileSize: maxBytes },
    storage: multerS3({
      s3: S3,
      bucket: AWS_BUCKET_NAME,
      contentType: multerS3.AUTO_CONTENT_TYPE,
      key: function (req, file, cb) {
        cb(null, `${userId}/${fileId}/${isVideo(file.mimetype) ? "video" : "thumbnail"}`);
      },
    }),
  });
};

// Removes whatever an upload that will not be recorded left in the bucket.
export const discardUpload = async (userId, videoId) => {
  try {
    await deleteFolderFromS3(`${userId}/${videoId}`);
  } catch (error) {
    console.error(error);
  }
};

const uploadErrorStatus = (error) => {
  if (error.status) return error.status;
  if (error.code === "LIMIT_FILE_SIZE") return 413;
  return error instanceof multer.MulterError ? 400 : 500;
};

export const handleUploadMiddleware = (req, res, next) => {
  try {
    const fileId = uuidv4();
    const userId = req.auth.id;
    const uploadMiddleware = generateUploadMiddleware(userId, fileId);
    // multer replaces req.body with client fields, so restore server-owned values after parsing.
    uploadMiddleware.array("files", 2)(req, res, async (err) => {
      if (err) {
        console.error(err);
        req.resume(); // drain the rest of the body so the response can be read
        // multer removes files it finished; this also covers any it had not.
        await discardUpload(userId, fileId);
        return res.status(uploadErrorStatus(err)).json({ message: err.message });
      }
      const videos = (req.files || []).filter((file) => isVideo(file.mimetype)).length;
      if (videos !== 1 || req.files.length !== 2) {
        await discardUpload(userId, fileId);
        return res.status(400).json({ message: "Send exactly one video and one thumbnail" });
      }
      req.body.id = req.auth.id;
      req.body.type = req.auth.type;
      req.body.videoId = fileId;
      next();
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
};
