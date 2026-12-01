import dotenv from "dotenv";
dotenv.config();

import fs from "fs";
import cors from "cors";
import express from "express";
import connectDB from "./config/db.js";

// Existing Routes
import authRoutes from "./routes/authRoutes.js";
import commitRoutes from "./routes/commitRoutes.js";
import inviteRoutes from "./routes/inviteRoutes.js";
import pullRequestRoutes from "./routes/pullRequestRoutes.js";
import projectRoutes from "./routes/projectRoutes.js";
import notificationRoutes from "./routes/notificationRoutes.js";
import branchRoutes from "./routes/branchRoutes.js";
import generationRoutes from "./routes/generationRoutes.js";

// Multi-Modal AI Platform Routes
import modelRoutes from "./routes/modelRoutes.js";
import videoRoutes from "./routes/videoRoutes.js";
import musicRoutes from "./routes/musicRoutes.js";
import ttsRoutes from "./routes/ttsRoutes.js";
import inspectionRoutes from "./routes/inspectionRoutes.js";
import assetRoutes from "./routes/assetRoutes.js";

connectDB();

const app = express();

app.use(express.json());
app.use(cors());

// Existing Core Routes
app.use("/api/auth", authRoutes);
app.use("/api/commit", commitRoutes);
app.use("/api/invite", inviteRoutes);
app.use("/api/pull_request", pullRequestRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/notification", notificationRoutes);
app.use("/api/branch", branchRoutes);
app.use("/api/generate", generationRoutes);

// Multi-Modal Upgrade Routes
app.use("/api/models", modelRoutes);
app.use("/api/video", videoRoutes);
app.use("/api/music", musicRoutes);
app.use("/api/tts", ttsRoutes);
app.use("/api/inspect", inspectionRoutes);
app.use("/api/assets", assetRoutes);

// TEST ROUTE
app.get("/hi", async (req, res) => {
    res.send("Hello from multi-modal backend!");
});

app.listen(process.env.PORT, () => {
    console.log(`Server running on port ${process.env.PORT}`);
});
