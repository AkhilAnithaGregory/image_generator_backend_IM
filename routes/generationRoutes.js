import express from "express";
import multer from "multer";
import authMiddleware from "../middleware/authMiddleware.js";
import { generateImage } from "../controllers/generationController.js";
import {
  segmentImage,
  verifyImageQuality,
  editSegment,
} from "../controllers/imageServiceController.js";

const router = express.Router();
const upload = multer({ dest: "uploads/" });

router.post(
  "/",
  authMiddleware,
  upload.fields([
    { name: "images", maxCount: 4 },
    { name: "previousImage", maxCount: 1 },
    { name: "drawing", maxCount: 1 },
  ]),
  generateImage
);

router.post("/segment", authMiddleware, upload.single("image"), segmentImage);
router.post("/verify-quality", authMiddleware, upload.single("image"), verifyImageQuality);
router.post("/edit-segment", authMiddleware, editSegment);

export default router;
