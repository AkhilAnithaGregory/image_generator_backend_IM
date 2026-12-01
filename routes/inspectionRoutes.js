import express from "express";
import multer from "multer";
import authMiddleware from "../middleware/authMiddleware.js";
import {
  analyzeDefects,
  getReports,
  getReportById,
  deleteReport,
} from "../controllers/inspectionController.js";

const router = express.Router();
const upload = multer({ dest: "uploads/" });

router.post("/analyze", authMiddleware, upload.single("media"), analyzeDefects);
router.get("/reports", authMiddleware, getReports);
router.get("/reports/:id", authMiddleware, getReportById);
router.delete("/reports/:id", authMiddleware, deleteReport);

export default router;
