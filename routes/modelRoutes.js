import express from "express";
import {
  getModels,
  getModelDetails,
  enhancePrompt,
} from "../controllers/modelController.js";

const router = express.Router();

router.get("/", getModels);
router.get("/:id", getModelDetails);
router.post("/enhance-prompt", enhancePrompt);

export default router;

