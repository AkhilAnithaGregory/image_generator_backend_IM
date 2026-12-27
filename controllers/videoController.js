import fs from "fs";
import path from "path";
import cloudinary from "../config/cloudinary.js";
import Project from "../models/Project.js";
import ProjectAsset from "../models/ProjectAsset.js";
import GenerationJob from "../models/GenerationJob.js";
import { createGeneratedProject } from "../helper/createGeneratedProject.js";
import { checkProjectAccess } from "../helper/projectHelper.js";
import {
  parseBooleanFlag,
  inspectVisualBuffer,
  runDeepAnalysisLoop,
} from "../services/deepAnalysisService.js";

const safeUnlink = (filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore cleanup error
    }
  }
};

const uploadVideoToCloudinary = async (filePath) => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: "ai-videos",
    resource_type: "video",
  });
  return result.secure_url;
};

const runVideoInteraction = async ({
  modelPath,
  promptText,
  mode,
  referenceImageBase64,
  referenceImageMimeType,
  duration,
  aspectRatio,
  negativePrompt,
}) => {
  let interactionInput;
  if (mode === "image-to-video" && referenceImageBase64) {
    interactionInput = [
      {
        type: "text",
        text: `Generate a smooth, cinematic video based on this reference image with duration ${duration}s and aspect ratio ${aspectRatio}. ${promptText} ${negativePrompt ? `Avoid: ${negativePrompt}` : ""}`,
      },
      {
        type: "image",
        mime_type: referenceImageMimeType || "image/png",
        data: referenceImageBase64,
      },
    ];
  } else {
    interactionInput = {
      type: "text",
      text: `Generate a high quality, cinematic ${duration}-second video with aspect ratio ${aspectRatio}. Prompt: ${promptText}. ${negativePrompt ? `Avoid: ${negativePrompt}` : ""}`,
    };
  }

  const interactionResponse = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/interactions?key=${process.env.GEMINI_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelPath,
        input: interactionInput,
        background: true,
      }),
    }
  );

  let interactionData = await interactionResponse.json();
  if (!interactionResponse.ok || interactionData.error) {
    throw new Error(interactionData.error?.message || "Video generation failed");
  }

  const pollStartedAt = Date.now();
  while (
    interactionData.status === "in_progress" ||
    interactionData.status === "processing"
  ) {
    if (!interactionData.id || Date.now() - pollStartedAt > 10 * 60 * 1000) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
    const pollResponse = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/interactions/${interactionData.id}?key=${process.env.GEMINI_API_KEY}`
    );
    interactionData = await pollResponse.json();

    if (!pollResponse.ok || interactionData.error) {
      throw new Error(interactionData.error?.message || "Video generation polling failed");
    }
  }

  const outputCandidates = [
    interactionData.output,
    ...(interactionData.steps || []).flatMap((step) => [
      step.content,
      step.outputs,
      step.output,
    ]),
  ];
  let videoData = null;
  let videoUri = null;
  let mimeType = "video/mp4";
  const visited = new Set();
  const findVideo = (value, inheritedVideoType = false) => {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((entry) => findVideo(entry, inheritedVideoType));
      return;
    }

    const type = String(value.type || value.mime_type || value.mimeType || "").toLowerCase();
    const isVideo = type ? type.includes("video") : inheritedVideoType;
    if (isVideo && typeof value.data === "string" && value.data) {
      videoData = value.data;
      mimeType = value.mime_type || value.mimeType || "video/mp4";
      return;
    }
    const uri = value.uri || value.video_uri || value.file_uri || value.url;
    if (isVideo && typeof uri === "string" && uri) {
      videoUri = uri;
      mimeType = value.mime_type || value.mimeType || "video/mp4";
      return;
    }
    Object.values(value).forEach((entry) => findVideo(entry, isVideo));
  };

  for (const step of interactionData.steps || []) {
    const items = step.content || step.outputs || [];
    for (const item of Array.isArray(items) ? items : [items]) {
      if (!item) continue;
      const itemType = String(item.type || item.mime_type || item.mimeType || "").toLowerCase();
      if (itemType.includes("video") || item.mime_type?.includes("video") || item.type === "video") {
        if (typeof item.data === "string" && item.data) {
          videoData = item.data;
          mimeType = item.mime_type || item.mimeType || "video/mp4";
          break;
        }
        if (item.uri || item.url) {
          videoUri = item.uri || item.url;
          mimeType = item.mime_type || item.mimeType || "video/mp4";
          break;
        }
      }
    }
    if (videoData || videoUri) break;
  }

  if (!videoData && !videoUri) {
    outputCandidates.forEach(findVideo);
  }

  if (videoUri) {
    if (!/^https?:\/\//i.test(videoUri)) {
      throw new Error("The model returned a non-downloadable video URI");
    }
    const videoResponse = await fetch(videoUri);
    if (!videoResponse.ok) {
      throw new Error(`Could not download generated video (${videoResponse.status})`);
    }
    const buffer = Buffer.from(await videoResponse.arrayBuffer());
    return { buffer, mimeType, interactionId: interactionData.id };
  }

  if (!videoData) {
    const errMessage =
      interactionData.status === "failed"
        ? interactionData.error?.message || "The model reported video generation failure"
        : `The model completed without a supported video payload (status: ${interactionData.status || "unknown"})`;
    throw new Error(errMessage);
  }

  return {
    buffer: Buffer.from(videoData, "base64"),
    mimeType,
    interactionId: interactionData.id,
  };
};

export const generateVideo = async (req, res) => {
  const referenceImage = req.files?.referenceImage?.[0];
  let tempFilePath = null;
  let job = null;

  try {
    const {
      prompt,
      modelName = "gemini-omni-1.1-flash",
      duration = 4,
      aspectRatio = "16:9",
      mode = "text-to-video",
      projectId,
      negativePrompt,
    } = req.body;
    const deepAnalysis = parseBooleanFlag(req.body.deepAnalysis);

    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ message: "Prompt is required" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ message: "GEMINI_API_KEY is not configured" });
    }

    job = await GenerationJob.create({
      project: projectId || null,
      user: req.user?.id || null,
      type: "video",
      model: modelName,
      status: "processing",
      progress: 20,
      input: { prompt, mode, duration, aspectRatio, negativePrompt, deepAnalysis },
    });

    const modelPath = modelName.startsWith("models/") ? modelName : `models/${modelName}`;
    const refBase64 =
      mode === "image-to-video" && referenceImage && fs.existsSync(referenceImage.path)
        ? fs.readFileSync(referenceImage.path).toString("base64")
        : null;
    const refMimeType = referenceImage?.mimetype || "image/png";

    const initialCandidate = await runVideoInteraction({
      modelPath,
      promptText: prompt,
      mode,
      referenceImageBase64: refBase64,
      referenceImageMimeType: refMimeType,
      duration,
      aspectRatio,
      negativePrompt,
    });

    let finalCandidate = initialCandidate;
    let qaResult = null;

    if (deepAnalysis) {
      qaResult = await runDeepAnalysisLoop({
        initialCandidate,
        repairStrategy: "replacement_regeneration",
        maxRepairAttempts: 2,
        inspectCandidateFn: (cand) =>
          inspectVisualBuffer({
            buffer: cand.buffer,
            mimeType: cand.mimeType || "video/mp4",
            mediaType: "video",
            prompt,
            modelName: "gemini-3.8-flash",
          }),
        generateCandidateFn: async ({ inspection }) => {
          const issues = (inspection?.defects || [])
            .map((d) => `${d.category}: ${d.description}`)
            .join("; ");
          const repairPrompt = `${prompt}. Correct these issues from the previous generation: ${issues || inspection?.summary || "visual artifacts or prompt mismatch"}`;
          const replacement = await runVideoInteraction({
            modelPath,
            promptText: repairPrompt,
            mode,
            referenceImageBase64: refBase64,
            referenceImageMimeType: refMimeType,
            duration,
            aspectRatio,
            negativePrompt,
          });
          return { ...replacement, repairPrompt };
        },
      });
      finalCandidate = qaResult.candidate;
    }

    const tempDir = "uploads";
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    tempFilePath = path.join(tempDir, `video-${Date.now()}.mp4`);
    fs.writeFileSync(tempFilePath, finalCandidate.buffer);

    const videoUrl = await uploadVideoToCloudinary(tempFilePath);
    safeUnlink(tempFilePath);
    tempFilePath = null;

    const qaMetadata = deepAnalysis
      ? {
          deepAnalysis: true,
          qaStatus: qaResult.qaStatus,
          qaApproved: qaResult.approved,
          repairAttempts: qaResult.repairAttempts,
          recheckOutcome: qaResult.recheckOutcome,
          repairStrategy: qaResult.repairStrategy,
          qaSummary: qaResult.inspection?.summary || "",
        }
      : { deepAnalysis: false };

    let generatedProject = null;
    let asset = null;
    if (projectId) {
      const existingProject = await Project.findById(projectId);
      const liveBranchId = existingProject?.liveBranch || null;
      asset = await ProjectAsset.create({
        project: projectId,
        branch: liveBranchId,
        user: req.user?.id || null,
        type: "video",
        subType: "generated",
        title: prompt.slice(0, 60),
        mediaUrl: videoUrl,
        model: modelName,
        prompt,
        metadata: {
          duration,
          aspectRatio,
          mode,
          mimeType: finalCandidate.mimeType,
          interactionId: finalCandidate.interactionId,
          ...qaMetadata,
        },
      });
      generatedProject = { asset, project: existingProject };
    } else if (req.user?.id) {
      generatedProject = await createGeneratedProject({
        userId: req.user.id,
        type: "video",
        prompt,
        title: prompt.slice(0, 60),
        mediaUrl: videoUrl,
        model: modelName,
        metadata: {
          duration,
          aspectRatio,
          mode,
          mimeType: finalCandidate.mimeType,
          interactionId: finalCandidate.interactionId,
          ...qaMetadata,
        },
      });
      asset = generatedProject?.asset || null;
    }

    job.status = "completed";
    job.progress = 100;
    job.output = { videoUrl, mimeType: finalCandidate.mimeType, ...qaMetadata };
    if (generatedProject?.project) job.project = generatedProject.project._id;
    await job.save();

    return res.status(201).json({
      success: true,
      videoUrl,
      jobId: job._id,
      asset,
      project: generatedProject?.project,
      branch: generatedProject?.branch,
      commit: generatedProject?.commit,
      prompt,
      modelName,
      duration,
      aspectRatio,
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
    console.error("Video generation error:", error.message);
    if (job) {
      try {
        job.status = "failed";
        job.error = error.message;
        await job.save();
      } catch {
        // ignore
      }
    }
    return res.status(500).json({ message: error.message || "Failed to generate video" });
  } finally {
    safeUnlink(tempFilePath);
    safeUnlink(referenceImage?.path);
  }
};

export const getVideoHistory = async (req, res) => {
  try {
    const { projectId } = req.query;
    const query = { type: "video" };
    if (projectId) {
      const { error } = await checkProjectAccess(projectId, req.user.id);
      if (error) return res.status(403).json({ message: error });
      query.project = projectId;
    } else {
      query.user = req.user.id;
    }

    const videos = await ProjectAsset.find(query)
      .sort({ createdAt: -1 })
      .limit(50);

    return res.status(200).json({ success: true, videos });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const deleteVideoAsset = async (req, res) => {
  try {
    const { id } = req.params;
    const asset = await ProjectAsset.findById(id);
    if (!asset) return res.status(404).json({ message: "Video not found" });
    const { error } = await checkProjectAccess(asset.project, req.user.id);
    if (error) return res.status(403).json({ message: error });
    await asset.deleteOne();
    return res.status(200).json({ success: true, message: "Video deleted successfully" });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
