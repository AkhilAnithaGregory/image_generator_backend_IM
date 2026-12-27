import fs from "fs";
import mongoose from "mongoose";
import { GoogleGenerativeAI } from "@google/generative-ai";
import cloudinary from "../config/cloudinary.js";
import DefectReport from "../models/DefectReport.js";
import ProjectAsset from "../models/ProjectAsset.js";
import { createGeneratedProject } from "../helper/createGeneratedProject.js";
import { checkProjectAccess } from "../helper/projectHelper.js";
import { parseStrictJsonResponse } from "../services/deepAnalysisService.js";
import { compareReferenceWithDinov2 } from "../services/dinov2Service.js";
import { combineGeminiAndDinov2 } from "../services/hybridInspectionService.js";

const safeUnlink = (filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore cleanup error
    }
  }
};

const uploadMediaToCloudinary = async (filePath, isVideo = false) => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: "ai-defect-inspections",
    resource_type: isVideo ? "video" : "image",
  });
  return result.secure_url;
};

export const analyzeDefects = async (req, res) => {
  const file = req.files?.media?.[0] || req.file;
  const referenceFile = req.files?.referenceMedia?.[0] || null;
  try {
    const {
      prompt = "Detect any scratches, cracks, physical damage, missing objects, visual inconsistencies, or unexpected defects.",
      modelName = "gemini-3.8-flash",
      projectId,
    } = req.body;

    if (!file || !fs.existsSync(file.path)) {
      return res.status(400).json({ message: "An image or video file is required for inspection" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ message: "GEMINI_API_KEY not configured" });
    }

    const isVideo = file.mimetype.startsWith("video/");
    const mediaUrl = await uploadMediaToCloudinary(file.path, isVideo);

    const fileBuffer = fs.readFileSync(file.path);
    const base64Data = fileBuffer.toString("base64");

    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: modelName });

    const systemPrompt = `You are a certified industrial visual inspector and advanced AI quality assurance engineer.
Examine the attached ${isVideo ? "video" : "image"} with high precision for any of the following defects:
1. Scratches, cracks, fractures, or structural deformities.
2. Missing components or incomplete assemblies.
3. Unwanted duplicate items, double-layer artifacts, or overlaps.
4. Visual inconsistencies, discolored spots, texture flaws, or unnatural distortions.
5. Foreign or unusual objects in the frame.

CRITICAL: You MUST respond in pure valid JSON format with NO markdown fences, NO preamble, matching this exact schema:
{
  "summary": "Concise high-level overview of the inspection findings",
  "inspectionStatus": "PASS" | "WARNING" | "DEFECT_DETECTED" | "FAIL",
  "defectCount": 0,
  "defectCategories": ["scratch", "crack", "damage", "missing_object", "duplicate_component", "visual_inconsistency", "unusual_object", "distortion", "other"],
  "defects": [
    {
      "category": "crack",
      "description": "Hairline fracture along the upper edge",
      "severity": "low" | "medium" | "high" | "critical",
      "confidence": 0.95,
      "boundingBox": { "x": 12, "y": 8, "width": 5, "height": 11 },
      "timestamp": null,
      "recommendation": "Resurface or replace component"
    }
  ],
  "recommendations": ["Actionable step 1", "Actionable step 2"],
  "finalAssessment": "Comprehensive conclusion on asset integrity and safety"
}`;
    const coordinateGuidance =
      "Bounding-box x, y, width, and height must be normalized percentages from 0 to 100 relative to the original image or video frame, with origin at the top-left. For video, timestamp is seconds. Use a null boundingBox when location cannot be identified.";

    const contents = [
      {
        inlineData: {
          mimeType: file.mimetype,
          data: base64Data,
        },
      },
      { text: `${systemPrompt}\n\n${coordinateGuidance}\n\nUSER INSPECTION FOCUS:\n${prompt}` },
    ];

    const result = await model.generateContent({
      contents: [{ role: "user", parts: contents }],
    });

    const responseText = result.response?.text() || "";
    const strictParsed = parseStrictJsonResponse(responseText);
    const parsedReport = strictParsed.ok
      ? strictParsed.data
      : {
          summary: strictParsed.error || "Inspection model returned a malformed response.",
          inspectionStatus: "FAIL",
          defectCount: 0,
          defectCategories: [],
          defects: [],
          recommendations: ["Retry inspection or review media manually"],
          finalAssessment: `Inspection failed due to malformed model response: ${strictParsed.error}`,
        };

    safeUnlink(file.path);

    // Preserve Method A (Gemini Baseline) independently
    const geminiBaseline = {
      ok: strictParsed.ok,
      passed:
        strictParsed.ok &&
        (parsedReport.inspectionStatus || "FAIL") === "PASS" &&
        (parsedReport.defects?.length || 0) === 0,
      inspectionStatus: parsedReport.inspectionStatus || "FAIL",
      summary: parsedReport.summary || "Inspection completed.",
      defectCount: parsedReport.defects?.length || 0,
      defects: parsedReport.defects || [],
      recommendations: parsedReport.recommendations || [],
    };

    // Method B: DINOv2 reference comparison + Hybrid verdict when reference image is supplied
    let referenceImageUrls = [];
    let dinov2Comparison = null;
    let hybridResult = null;
    let inspectionMethod = "gemini_baseline";

    if (!isVideo && referenceFile && fs.existsSync(referenceFile.path)) {
      const refBuffer = fs.readFileSync(referenceFile.path);
      const refUrl = await uploadMediaToCloudinary(referenceFile.path, false);
      referenceImageUrls = [refUrl];
      safeUnlink(referenceFile.path);

      dinov2Comparison = await compareReferenceWithDinov2({
        referenceBuffer: refBuffer,
        generatedBuffer: fileBuffer,
      });

      hybridResult = combineGeminiAndDinov2({
        geminiBaseline,
        dinov2Comparison,
      });
      inspectionMethod = "hybrid";
    }

    // Save DefectReport in DB
    const report = await DefectReport.create({
      project: projectId || null,
      user: req.user?.id || null,
      title: `${isVideo ? "Video" : "Image"} Inspection: ${parsedReport.inspectionStatus || "Report"}`,
      mediaUrl,
      mediaType: isVideo ? "video" : "image",
      prompt,
      model: modelName,
      summary: parsedReport.summary || "Inspection completed.",
      inspectionStatus: parsedReport.inspectionStatus || "PASS",
      defectCount: parsedReport.defects?.length || 0,
      defectCategories: parsedReport.defectCategories || [],
      defects: parsedReport.defects || [],
      recommendations: parsedReport.recommendations || [],
      finalAssessment: parsedReport.finalAssessment || "Assessment completed.",
      referenceImageUrls,
      inspectionMethod,
      geminiBaseline,
      dinov2Comparison,
      hybridResult,
      metadata: {
        originalFilename: file.originalname,
        boundingBoxFormat: "percent",
      },
    });

    // Also persist in unified ProjectAsset
    let generatedProject = null;
    if (projectId) {
      const existingProject = await Project.findById(projectId).catch(() => null);
      await ProjectAsset.create({
        project: projectId,
        branch: existingProject?.liveBranch || null,
        user: req.user?.id || null,
        type: "detect-error",
        subType: "report",
        title: report.title,
        mediaUrl,
        model: modelName,
        prompt,
        metadata: {
          reportId: report._id,
          inspectionStatus: report.inspectionStatus,
          defectCount: report.defectCount,
          mediaType: isVideo ? "video" : "image",
        },
      });
    } else if (req.user?.id) {
      generatedProject = await createGeneratedProject({
        userId: req.user.id,
        type: "detect-error",
        prompt,
        title: report.title,
        mediaUrl,
        model: modelName,
        mediaType: isVideo ? "video" : "image",
        metadata: {
          reportId: report._id.toString(),
          inspectionStatus: report.inspectionStatus,
          defectCount: report.defectCount,
          boundingBoxFormat: "percent",
        },
      });
      if (generatedProject?.project) {
        report.project = generatedProject.project._id;
        await report.save();
      }
    }

    return res.status(201).json({
      success: true,
      report,
      project: generatedProject?.project,
      branch: generatedProject?.branch,
      commit: generatedProject?.commit,
    });
  } catch (error) {
    console.error("Defect analysis error:", error);
    return res.status(500).json({ message: error.message || "Defect analysis failed" });
  } finally {
    safeUnlink(file?.path);
    safeUnlink(referenceFile?.path);
  }
};

export const checkReportAccess = async (report, userId, checkProjectAccessFn = checkProjectAccess) => {
  if (!report) {
    return { error: "Inspection report not found", status: 404 };
  }
  if (report.project) {
    const { error } = await checkProjectAccessFn(report.project, userId);
    if (error) return { error, status: error === "Project not found" ? 404 : 403 };
    return { ok: true };
  }
  if (!report.user || report.user.toString() !== String(userId)) {
    return { error: "Unauthorized", status: 403 };
  }
  return { ok: true };
};

export const getReports = async (req, res) => {
  try {
    const { projectId } = req.query;
    const query = {};
    if (projectId) {
      const { error } = await checkProjectAccess(projectId, req.user.id);
      if (error) return res.status(403).json({ message: error });
      query.project = projectId;
    } else {
      query.user = req.user.id;
    }

    const reports = await DefectReport.find(query)
      .sort({ createdAt: -1 })
      .limit(50);

    return res.status(200).json({ success: true, reports });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const getReportByImageId = async (req, res) => {
  try {
    const { imageId } = req.params;
    if (!imageId) {
      return res.status(400).json({ message: "imageId is required" });
    }

    const orFilters = [{ imageId: String(imageId) }];
    if (mongoose.Types.ObjectId.isValid(imageId)) {
      orFilters.push({ assetId: imageId }, { commitId: imageId });
    }

    const report = await DefectReport.findOne({ $or: orFilters }).sort({ createdAt: -1 });
    const access = await checkReportAccess(report, req.user.id);
    if (access.error) {
      return res.status(access.status).json({ message: access.error });
    }

    return res.status(200).json({ success: true, report });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const getReportById = async (req, res) => {
  try {
    const { id } = req.params;
    const report = await DefectReport.findById(id);
    const access = await checkReportAccess(report, req.user.id);
    if (access.error) {
      return res.status(access.status).json({ message: access.error });
    }
    return res.status(200).json({ success: true, report });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const deleteReport = async (req, res) => {
  try {
    const { id } = req.params;
    const report = await DefectReport.findById(id);
    const access = await checkReportAccess(report, req.user.id);
    if (access.error) {
      return res.status(access.status).json({ message: access.error });
    }
    await report.deleteOne();
    await ProjectAsset.deleteMany({ "metadata.reportId": id });
    return res.status(200).json({ success: true, message: "Report deleted successfully" });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
