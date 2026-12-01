import express from "express";
import multer from "multer";
import authMiddleware from "../middleware/authMiddleware.js";
import { generateVideo, getVideoHistory, deleteVideoAsset } from "../controllers/videoController.js";

const router = express.Router();
const upload = multer({ dest: "uploads/" });

router.post(
  "/generate",
  authMiddleware,
  upload.fields([{ name: "referenceImage", maxCount: 1 }]),
  generateVideo
);
router.get("/history", authMiddleware, getVideoHistory);
router.delete("/:id", authMiddleware, deleteVideoAsset);

export default router;
