import express from "express";
import authMiddleware from "../middleware/authMiddleware.js";
import { generateTTS } from "../controllers/ttsController.js";

const router = express.Router();

router.post("/generate", authMiddleware, generateTTS);

export default router;
