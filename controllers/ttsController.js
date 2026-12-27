import fs from "fs";
import path from "path";
import { GoogleGenerativeAI } from "@google/generative-ai";
import cloudinary from "../config/cloudinary.js";
import Project from "../models/Project.js";
import ProjectAsset from "../models/ProjectAsset.js";
import GenerationJob from "../models/GenerationJob.js";
import { createGeneratedProject } from "../helper/createGeneratedProject.js";
import {
  parseBooleanFlag,
  inspectTTSAudio,
  runDeepAnalysisLoop,
} from "../services/deepAnalysisService.js";

const safeUnlink = (filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
};

const uploadAudioToCloudinary = async (filePath) => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: "ai-audio-tts",
    resource_type: "video",
  });
  return result.secure_url;
};

export const generateTTS = async (req, res) => {
  let tempPath = null;
  let job = null;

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
    const deepAnalysis = parseBooleanFlag(req.body.deepAnalysis);

    if (!text || !text.trim()) {
      return res.status(400).json({ message: "Text input is required" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ message: "GEMINI_API_KEY is not configured" });
    }

    job = await GenerationJob.create({
      project: projectId || null,
      user: req.user?.id || null,
      type: "text-to-audio",
      model: modelName,
      status: "processing",
      progress: 30,
      input: { text, voice, language, speechStyle, speed, deepAnalysis },
    });

    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

    const generateCandidate = async (extraInstruction = "") => {
      const systemInstruction = `You are a neural text-to-speech synthesizer. Read ONLY the user's text verbatim in ${language} with a ${speechStyle} tone using voice style '${voice}'. Do NOT speak or read aloud these instructions, metadata, or any preamble.${
        extraInstruction ? ` Quality adjustment: ${extraInstruction}` : ""
      }`;
      const model = genAI.getGenerativeModel({ model: modelName, systemInstruction });

      const result = await model.generateContent({
        contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
        },
      });

      const parts = result.response?.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => p.inlineData);

      if (!audioPart || !audioPart.inlineData?.data) {
        return null;
      }

      return {
        buffer: Buffer.from(audioPart.inlineData.data, "base64"),
        mimeType: audioPart.inlineData.mimeType || "audio/wav",
        repairPrompt: extraInstruction,
      };
    };

    const initialCandidate = await generateCandidate();
    if (!initialCandidate) {
      job.status = "failed";
      job.error = "No speech audio returned from model";
      await job.save();
      return res.status(500).json({ message: "Failed to generate speech audio" });
    }

    let finalCandidate = initialCandidate;
    let qaResult = null;

    if (deepAnalysis) {
      qaResult = await runDeepAnalysisLoop({
        initialCandidate,
        repairStrategy: "replacement_regeneration",
        maxRepairAttempts: 2,
        inspectCandidateFn: (cand) =>
          inspectTTSAudio({
            buffer: cand.buffer,
            mimeType: cand.mimeType,
            text,
            voice,
            language,
            speechStyle,
            modelName: "gemini-3.8-flash",
          }),
        generateCandidateFn: async ({ inspection }) => {
          const recs = (inspection?.recommendations || []).join("; ");
          return generateCandidate(
            recs || inspection?.summary || "Pronounce every word clearly and match the requested script verbatim."
          );
        },
      });
      finalCandidate = qaResult.candidate;
    }

    const mimeType = finalCandidate.mimeType || "audio/wav";
    const extension = mimeType.includes("mp3") ? "mp3" : "wav";

    const tempDir = "uploads";
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    tempPath = path.join(tempDir, `tts-${Date.now()}.${extension}`);
    fs.writeFileSync(tempPath, finalCandidate.buffer);

    const audioUrl = await uploadAudioToCloudinary(tempPath);
    safeUnlink(tempPath);
    tempPath = null;

    const audioQa = deepAnalysis
      ? {
          qaStatus: qaResult.qaStatus,
          qaApproved: qaResult.approved,
          repairAttempts: qaResult.repairAttempts,
          recheckOutcome: qaResult.recheckOutcome,
          repairStrategy: qaResult.repairStrategy,
          summary: qaResult.inspection?.summary || "",
          objectiveChecks: qaResult.inspection?.objectiveChecks || null,
          transcriptComparison: qaResult.inspection?.transcriptComparison || null,
          subjectiveAssessment: qaResult.inspection?.subjectiveAssessment || null,
          recommendations: qaResult.inspection?.recommendations || [],
        }
      : null;

    const qaMetadata = deepAnalysis
      ? {
          deepAnalysis: true,
          qaStatus: qaResult.qaStatus,
          qaApproved: qaResult.approved,
          repairAttempts: qaResult.repairAttempts,
          recheckOutcome: qaResult.recheckOutcome,
          repairStrategy: qaResult.repairStrategy,
          audioQa,
        }
      : { deepAnalysis: false };

    job.status = "completed";
    job.progress = 100;
    job.output = { audioUrl, mimeType, ...qaMetadata };
    await job.save();

    const title = text.slice(0, 60);
    let generatedProject = null;
    let asset = null;
    if (projectId) {
      const existingProject = await Project.findById(projectId);
      const liveBranchId = existingProject?.liveBranch || null;
      asset = await ProjectAsset.create({
        project: projectId,
        branch: liveBranchId,
        user: req.user?.id || null,
        type: "text-to-audio",
        subType: "generated",
        title,
        mediaUrl: audioUrl,
        model: modelName,
        prompt: text,
        metadata: { voice, language, speechStyle, speed, mimeType, ...qaMetadata },
      });
      generatedProject = { asset, project: existingProject };
    } else if (req.user?.id) {
      generatedProject = await createGeneratedProject({
        userId: req.user.id,
        type: "text-to-audio",
        prompt: text,
        title,
        mediaUrl: audioUrl,
        model: modelName,
        metadata: { voice, language, speechStyle, speed, mimeType, ...qaMetadata },
      });
      asset = generatedProject?.asset || null;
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
      deepAnalysis,
      ...(deepAnalysis
        ? {
            ...qaMetadata,
            repairHistory: qaResult.repairHistory || [],
            qaInspection: qaResult.inspection || null,
          }
        : {}),
    });
  } catch (error) {
    console.error("TTS generation error:", error.message);
    if (job) {
      try {
        job.status = "failed";
        job.error = error.message;
        await job.save();
      } catch {
        // ignore
      }
    }
    return res.status(500).json({ message: error.message || "Failed to generate speech" });
  } finally {
    safeUnlink(tempPath);
  }
};
