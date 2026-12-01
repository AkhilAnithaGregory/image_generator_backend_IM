import fs from "fs";
import path from "path";
import { GoogleGenerativeAI } from "@google/generative-ai";
import cloudinary from "../config/cloudinary.js";
import ProjectAsset from "../models/ProjectAsset.js";
import GenerationJob from "../models/GenerationJob.js";
import { createGeneratedProject } from "../helper/createGeneratedProject.js";

const uploadAudioToCloudinary = async (filePath) => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: "ai-audio-tts",
    resource_type: "video",
  });
  return result.secure_url;
};

export const generateTTS = async (req, res) => {
  try {
    const {
      text,
      modelName = "gemini-3.8-flash-tts",
      voice = "Puck",
      language = "en-US",
      speechStyle = "Natural",
      speed = 1.0,
      projectId,
    } = req.body;

    if (!text || !text.trim()) {
      return res.status(400).json({ message: "Text input is required" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ message: "GEMINI_API_KEY is not configured" });
    }

    const job = await GenerationJob.create({
      project: null,
      user: req.user?.id || null,
      type: "text-to-audio",
      model: modelName,
      status: "processing",
      progress: 30,
      input: { text, voice, language, speechStyle, speed },
    });

    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: modelName });

    // Request TTS audio from model
    const promptInstruction = `Synthesize speech in ${language} with a ${speechStyle} tone using voice style '${voice}'.\nText: ${text}`;

    const result = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: promptInstruction }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
      },
    });

    const parts = result.response?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p.inlineData);

    if (!audioPart || !audioPart.inlineData?.data) {
      job.status = "failed";
      job.error = "No speech audio returned from model";
      await job.save();
      return res.status(500).json({ message: "Failed to generate speech audio" });
    }

    const buffer = Buffer.from(audioPart.inlineData.data, "base64");
    const mimeType = audioPart.inlineData.mimeType || "audio/wav";
    const extension = mimeType.includes("mp3") ? "mp3" : "wav";

    const tempDir = "uploads";
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, `tts-${Date.now()}.${extension}`);
    fs.writeFileSync(tempPath, buffer);

    const audioUrl = await uploadAudioToCloudinary(tempPath);
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);

    job.status = "completed";
    job.progress = 100;
    job.output = { audioUrl, mimeType };
    await job.save();

    // Store in unified project assets so the asset tree knows about it
    const title = text.slice(0, 60);
    const generatedProject = await createGeneratedProject({
      userId: req.user?.id,
      type: "text-to-audio",
      prompt: text,
      title,
      mediaUrl: audioUrl,
      model: modelName,
      metadata: { voice, language, speechStyle, speed, mimeType },
    });
    let asset = generatedProject?.asset || null;
    if (!generatedProject && projectId) {
      asset = await ProjectAsset.create({
        project: projectId,
        user: req.user?.id || null,
        type: "text-to-audio",
        subType: "generated",
        title,
        mediaUrl: audioUrl,
        model: modelName,
        prompt: text,
        metadata: { voice, language, speechStyle, speed, mimeType },
      });
    }
    if (generatedProject?.project) {
      job.project = generatedProject.project._id;
      await job.save();
    }

    return res.status(201).json({
      success: true,
      audioUrl,
      jobId: job._id,
      asset,
      project: generatedProject?.project,
      branch: generatedProject?.branch,
      commit: generatedProject?.commit,
      text,
      voice,
      language,
      modelName,
    });
  } catch (error) {
    console.error("TTS generation error:", error);
    return res.status(500).json({ message: error.message || "Failed to generate speech" });
  }
};
