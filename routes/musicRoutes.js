import express from "express";
import authMiddleware from "../middleware/authMiddleware.js";
import {
  generateMusic,
  getMusicHistory,
  deleteMusicAsset,
} from "../controllers/musicController.js";

const router = express.Router();

router.post("/generate", authMiddleware, generateMusic);
router.get("/history", authMiddleware, getMusicHistory);
router.delete("/:id", authMiddleware, deleteMusicAsset);

export default router;
