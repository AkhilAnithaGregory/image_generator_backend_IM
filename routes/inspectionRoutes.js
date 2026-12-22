import express from "express";
import multer from "multer";
import authMiddleware from "../middleware/authMiddleware.js";
import {
  analyzeDefects,
  getReports,
  getReportById,
  getReportByImageId,
  deleteReport,
} from "../controllers/inspectionController.js";

const router = express.Router();
const upload = multer({ dest: "uploads/" });

router.post(
  "/analyze",
  authMiddleware,
  upload.fields([
    { name: "media", maxCount: 1 },
    { name: "referenceMedia", maxCount: 1 },
  ]),
  analyzeDefects
);
router.get("/reports", authMiddleware, getReports);
router.get("/reports/by-image/:imageId", authMiddleware, getReportByImageId);
router.get("/reports/:id", authMiddleware, getReportById);
router.delete("/reports/:id", authMiddleware, deleteReport);

export default router;
