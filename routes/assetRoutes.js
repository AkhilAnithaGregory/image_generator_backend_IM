import express from "express";
import authMiddleware from "../middleware/authMiddleware.js";
import {
  getProjectAssets,
  updateAsset,
  deleteAsset,
} from "../controllers/assetController.js";

const router = express.Router();

router.get("/project/:projectId", authMiddleware, getProjectAssets);
router.put("/:id", authMiddleware, updateAsset);
router.delete("/:id", authMiddleware, deleteAsset);

export default router;
