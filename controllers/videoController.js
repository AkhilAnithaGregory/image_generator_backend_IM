import fs from "fs";
import path from "path";
import cloudinary from "../config/cloudinary.js";
import ProjectAsset from "../models/ProjectAsset.js";
import GenerationJob from "../models/GenerationJob.js";
import { createGeneratedProject } from "../helper/createGeneratedProject.js";
import { checkProjectAccess } from "../helper/projectHelper.js";

const uploadVideoToCloudinary = async (filePath) => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: "ai-videos",
    resource_type: "video",
  });
  return result.secure_url;
};

export const generateVideo = async (req, res) => {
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

    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ message: "Prompt is required" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ message: "GEMINI_API_KEY is not configured" });
    }

    // Create job tracker
    const job = await GenerationJob.create({
      project: null,
      user: req.user?.id || null,
      type: "video",
      model: modelName,
      status: "processing",
      progress: 20,
      input: { prompt, mode, duration, aspectRatio, negativePrompt },
    });

    const referenceImage = req.files?.referenceImage?.[0];
    let interactionInput;

    if (mode === "image-to-video" && referenceImage && fs.existsSync(referenceImage.path)) {
      const imgBase64 = fs.readFileSync(referenceImage.path).toString("base64");
      interactionInput = [
        {
          type: "text",
          text: `Generate a smooth, cinematic video based on this reference image with duration ${duration}s and aspect ratio ${aspectRatio}. ${prompt} ${negativePrompt ? `Avoid: ${negativePrompt}` : ""}`,
        },
        {
          type: "image",
          mime_type: referenceImage.mimetype || "image/png",
          data: imgBase64,
        },
      ];
    } else {
      interactionInput = {
        type: "text",
        text: `Generate a high quality, cinematic ${duration}-second video with aspect ratio ${aspectRatio}. Prompt: ${prompt}. ${negativePrompt ? `Avoid: ${negativePrompt}` : ""}`,
      };
    }

    const modelPath = modelName.startsWith("models/") ? modelName : `models/${modelName}`;

    // Call Gemini Interactions API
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
      const errMsg = interactionData.error?.message || "Video generation failed";
      job.status = "failed";
      job.error = errMsg;
      await job.save();
      return res.status(500).json({ message: errMsg });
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
        const errMsg = interactionData.error?.message || "Video generation polling failed";
        job.status = "failed";
        job.error = errMsg;
        await job.save();
        return res.status(500).json({ message: errMsg });
      }
    }

    // The Interactions API returns data under "content", not "outputs"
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
    // Direct check for steps[].content[] items with video data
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
        job.status = "failed";
        job.error = "The model returned a non-downloadable video URI";
        await job.save();
        return res.status(502).json({ message: job.error });
      }
      const videoResponse = await fetch(videoUri);
      if (!videoResponse.ok) {
        job.status = "failed";
        job.error = `Could not download generated video (${videoResponse.status})`;
        await job.save();
        return res.status(502).json({ message: job.error });
      }
      const tempDir = "uploads";
      if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
      const tempFilePath = path.join(tempDir, `video-${Date.now()}.mp4`);
      fs.writeFileSync(tempFilePath, Buffer.from(await videoResponse.arrayBuffer()));
      const videoUrl = await uploadVideoToCloudinary(tempFilePath);
      fs.unlinkSync(tempFilePath);
      if (referenceImage && fs.existsSync(referenceImage.path)) fs.unlinkSync(referenceImage.path);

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
          metadata: { duration, aspectRatio, mode, mimeType, interactionId: interactionData.id },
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
          metadata: { duration, aspectRatio, mode, mimeType, interactionId: interactionData.id },
        });
        asset = generatedProject?.asset || null;
      }

      job.status = "completed";
      job.progress = 100;
      job.output = { videoUrl, mimeType };
      if (generatedProject?.project) job.project = generatedProject.project._id;
      await job.save();

      return res.status(201).json({
        success: true,
        videoUrl,
        jobId: job._id,
        asset: generatedProject?.asset,
        project: generatedProject?.project,
        branch: generatedProject?.branch,
        commit: generatedProject?.commit,
        prompt,
        modelName,
        duration,
        aspectRatio,
      });
    }

    if (!videoData) {
      job.status = "failed";
      job.error =
        interactionData.status === "failed"
          ? interactionData.error?.message || "The model reported video generation failure"
          : `The model completed without a supported video payload (status: ${interactionData.status || "unknown"})`;
      await job.save();
      return res.status(502).json({ message: job.error });
    }

    // Save temporary video file and upload to Cloudinary
    const tempDir = "uploads";
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const tempFilePath = path.join(tempDir, `video-${Date.now()}.mp4`);
    fs.writeFileSync(tempFilePath, Buffer.from(videoData, "base64"));

    const videoUrl = await uploadVideoToCloudinary(tempFilePath);
    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
    if (referenceImage && fs.existsSync(referenceImage.path)) {
      fs.unlinkSync(referenceImage.path);
    }

    // Update job
    job.status = "completed";
    job.progress = 100;
    job.output = { videoUrl, mimeType };
    await job.save();

    // Persist to unified ProjectAsset if projectId provided or as global user asset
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
        metadata: { duration, aspectRatio, mode, mimeType, interactionId: interactionData.id },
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
        metadata: { duration, aspectRatio, mode, mimeType, interactionId: interactionData.id },
      });
      asset = generatedProject?.asset || null;
    }
    if (generatedProject?.project) {
      job.project = generatedProject.project._id;
      await job.save();
    }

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
    });
  } catch (error) {
    console.error("Video generation error:", error);
    return res.status(500).json({ message: error.message || "Failed to generate video" });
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
