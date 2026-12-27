import fs from "fs";
import { GoogleGenerativeAI } from "@google/generative-ai";
import cloudinary from "../config/cloudinary.js";
import Project from "../models/Project.js";
import ProjectAsset from "../models/ProjectAsset.js";
import GenerationJob from "../models/GenerationJob.js";
import { createGeneratedProject } from "../helper/createGeneratedProject.js";
import {
  parseBooleanFlag,
  inspectVisualBuffer,
  runDeepAnalysisLoop,
  persistImageDeepAnalysisReport,
} from "../services/deepAnalysisService.js";
import { runHybridVisualInspection } from "../services/hybridInspectionService.js";

const uploadToCloudinary = async (filePath) => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: "ai-generator",
  });
  return result.secure_url;
};

const safeUnlink = (filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore cleanup error
    }
  }
};

export const generateImage = async (req, res) => {
  const uploadedImages = req.files?.images || [];
  const previousImage = req.files?.previousImage || [];
  const drawingImage = req.files?.drawing || [];
  let tempGeneratedPath = null;

  try {
    const { prompt, aspectRatio, modelName, style, projectId, createNewProject } = req.body;
    const deepAnalysis = parseBooleanFlag(req.body.deepAnalysis);

    if (!prompt) {
      return res.status(400).json({
        message: "Prompt is required",
      });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        message: "GEMINI_API_KEY not set",
      });
    }

    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({
      model: modelName || "gemini-3.1-flash-image-preview",
    });

    const hasDrawing = drawingImage.length > 0 && fs.existsSync(drawingImage[0].path);
    const hasBase = previousImage.length > 0 && fs.existsSync(previousImage[0].path);
    const hasUploaded = uploadedImages.length > 0;

    let styleInstruction = "";
    if (style && style.trim()) {
      styleInstruction = `\nVisual Style & Aesthetics: ${style.trim()}`;
    }

    let enhancedPrompt = prompt;
    const contents = [];

    // Case 1: Inpainting with drawing mask on base canvas image
    if (hasDrawing && hasBase) {
      if (hasUploaded) {
        enhancedPrompt = `You are an expert AI image editor performing masked inpainting.
USER PROMPT: ${prompt}${styleInstruction}

TASK:
Redraw ONLY the area indicated by the MASK IMAGE on the BASE IMAGE. In this masked area, incorporate the person/subject shown in the attached REFERENCE IMAGES. Faithfully preserve their facial features, identity, expression, and appearance while seamlessly blending with the surrounding base image.`;
      } else {
        enhancedPrompt = `You are an expert AI image editor performing masked inpainting.
USER PROMPT: ${prompt}${styleInstruction}

TASK:
Redraw ONLY the area indicated by the MASK IMAGE on the BASE IMAGE according to the prompt, seamlessly blending with the base image.`;
      }

      contents.push({ text: "BASE IMAGE (current scene):" });
      contents.push({
        inlineData: {
          mimeType: previousImage[0].mimetype,
          data: fs.readFileSync(previousImage[0].path).toString("base64"),
        },
      });

      contents.push({ text: "MASK IMAGE (indicates area to modify/inpaint):" });
      contents.push({
        inlineData: {
          mimeType: drawingImage[0].mimetype,
          data: fs.readFileSync(drawingImage[0].path).toString("base64"),
        },
      });

      if (hasUploaded) {
        contents.push({ text: "REFERENCE IMAGES (use this person/subject/face to inpaint):" });
        for (const img of uploadedImages) {
          if (fs.existsSync(img.path)) {
            contents.push({
              inlineData: {
                mimeType: img.mimetype,
                data: fs.readFileSync(img.path).toString("base64"),
              },
            });
          }
        }
      }

      contents.push({ text: enhancedPrompt });
    }
    // Case 2: Adding / integrating uploaded reference subject into existing canvas base image
    else if (hasBase && hasUploaded) {
      enhancedPrompt = `You are an elite professional photo compositor and retoucher with expertise in creating photorealistic composites.
USER PROMPT: ${prompt}${styleInstruction}

TASK:
You are provided with a BASE SCENE IMAGE and one or more REFERENCE IMAGES showing specific people/subjects.
Your goal is to create a single, perfectly composited final image where the reference people are naturally integrated into the base scene.

CRITICAL INSTRUCTIONS (follow ALL strictly):

1. FACE & IDENTITY PRESERVATION (HIGHEST PRIORITY):
   - You MUST replicate each person's EXACT face: facial bone structure, eye shape & color, nose shape, lip shape, eyebrow thickness, jawline, chin, forehead proportions.
   - Preserve their EXACT hair color, hair texture, hairstyle length, and hair parting.
   - Preserve their skin tone, complexion, and any visible distinguishing features (moles, freckles, dimples, etc.).
   - The faces in the final image must be clearly recognizable as the SAME people from the reference images.

2. SCENE-APPROPRIATE WARDROBE ADAPTATION:
   - Do NOT keep the reference person's original clothing if it clashes with the scene context.
   - Dress them in clothing that naturally fits the scene's theme, setting, and mood (e.g., if it's a Christmas scene, put them in festive/holiday attire; if formal, dress them formally).
   - The clothing should look like it belongs in the scene, matching the style and era of other people present.

3. NATURAL SCALE, PERSPECTIVE & POSITIONING:
   - Match the body proportions, height scale, and perspective angle of the existing people in the base scene.
   - Position the added people at a natural distance and angle relative to others, respecting depth of field and spatial relationships.
   - Ensure their feet/ground contact point is consistent with the scene's floor/ground plane.

4. LIGHTING & COLOR HARMONY:
   - Match the EXACT lighting direction, intensity, color temperature, and shadow angles from the base scene.
   - Apply the same color grading, contrast level, and film grain/noise pattern as the base scene.
   - Ensure shadows cast by the added person are consistent with other shadows in the scene.

5. SEAMLESS BLENDING:
   - There should be NO visible seams, edges, or artifacts where the new person meets the background.
   - All existing people, objects, and background elements in the BASE SCENE must remain COMPLETELY UNCHANGED.
   - The final result should look like a single photograph where everyone was present together.

6. NATURAL INTERACTION & POSING:
   - Give the added person a natural, relaxed pose that fits the scene's mood and context.
   - If the scene involves interaction (group photo, gathering), pose them as a natural participant.
   - Their eye direction and body language should feel cohesive with the group.`;

      contents.push({ text: "BASE SCENE IMAGE (the existing scene — all existing elements must be preserved exactly):" });
      contents.push({
        inlineData: {
          mimeType: previousImage[0].mimetype,
          data: fs.readFileSync(previousImage[0].path).toString("base64"),
        },
      });

      contents.push({ text: "REFERENCE IMAGES — these are the SPECIFIC people to add. PRESERVE their exact face, identity, and likeness. ADAPT their clothing to fit the scene:" });
      for (const img of uploadedImages) {
        if (fs.existsSync(img.path)) {
          contents.push({
            inlineData: {
              mimeType: img.mimetype,
              data: fs.readFileSync(img.path).toString("base64"),
            },
          });
        }
      }

      contents.push({ text: enhancedPrompt });
    }
    // Case 3: Generating a new image guided by uploaded reference images (no base canvas image)
    else if (hasUploaded) {
      enhancedPrompt = `You are an elite professional AI photographer and portrait artist.
USER PROMPT: ${prompt}${styleInstruction}

TASK:
Generate a new photorealistic, high-quality image fulfilling the user's prompt.

CRITICAL INSTRUCTIONS:
1. FACE & IDENTITY (HIGHEST PRIORITY): The attached REFERENCE IMAGES show the EXACT person(s) who must appear in the generated image. You MUST replicate their precise facial bone structure, eye shape & color, nose, lips, jawline, chin, eyebrows, hair color, hair texture, hairstyle, skin tone, and any distinguishing features (moles, freckles, dimples).
2. The person in the final image must be IMMEDIATELY recognizable as the same individual from the reference.
3. Adapt their clothing, pose, expression, and setting to match the user's prompt and scene context.
4. Ensure professional-quality lighting, composition, and photorealistic rendering.`;

      contents.push({ text: "REFERENCE IMAGES — these show the EXACT person(s) whose face, identity, and likeness MUST be faithfully reproduced:" });
      for (const img of uploadedImages) {
        if (fs.existsSync(img.path)) {
          contents.push({
            inlineData: {
              mimeType: img.mimetype,
              data: fs.readFileSync(img.path).toString("base64"),
            },
          });
        }
      }

      contents.push({ text: enhancedPrompt });
    }
    // Case 4: Variation / update of base canvas image alone (no uploaded reference images)
    else if (hasBase) {
      enhancedPrompt = `You are an AI image editor.
USER PROMPT: ${prompt}${styleInstruction}

TASK:
Using the attached BASE IMAGE as the visual foundation, generate an updated version or variation fulfilling the prompt while maintaining visual continuity.`;

      contents.push({ text: "BASE IMAGE FOR VARIATION:" });
      contents.push({
        inlineData: {
          mimeType: previousImage[0].mimetype,
          data: fs.readFileSync(previousImage[0].path).toString("base64"),
        },
      });

      contents.push({ text: enhancedPrompt });
    }
    // Case 5: Pure text prompt
    else {
      enhancedPrompt = `${prompt}${styleInstruction}`;
      contents.push({ text: enhancedPrompt });
    }

    const result = await model.generateContent({
      contents: [{ role: "user", parts: contents }],
      generationConfig: {
        responseModalities: ["IMAGE", "TEXT"],
        imageConfig: {
          aspectRatio: aspectRatio || "1:1",
        },
      },
    });

    const candidate = result.response?.candidates?.[0];

    if (!candidate) {
      return res.status(500).json({
        message: "No response from model",
      });
    }

    const parts = candidate?.content?.parts || [];
    const imagePart = parts.find((p) => p.inlineData);
    const textPart = parts.find((p) => p.text);

    if (!imagePart) {
      return res.status(500).json({
        message: "No image generated",
      });
    }

    const initialBuffer = Buffer.from(imagePart.inlineData.data, "base64");
    const initialMimeType = imagePart.inlineData.mimeType || "image/png";
    let finalBuffer = initialBuffer;
    let finalText = textPart?.text || "";
    let qaResult = null;
    let latestHybridPayload = null;

    const primaryReferenceBuffer =
      uploadedImages.length > 0 && fs.existsSync(uploadedImages[0].path)
        ? fs.readFileSync(uploadedImages[0].path)
        : null;

    if (deepAnalysis) {
      qaResult = await runDeepAnalysisLoop({
        initialCandidate: {
          buffer: initialBuffer,
          mimeType: initialMimeType,
          text: finalText,
        },
        repairStrategy: "image_edit",
        maxRepairAttempts: 2,
        inspectCandidateFn: async (cand) => {
          if (primaryReferenceBuffer) {
            const hybridOut = await runHybridVisualInspection({
              generatedBuffer: cand.buffer,
              generatedMimeType: cand.mimeType || "image/png",
              referenceBuffer: primaryReferenceBuffer,
              prompt,
              modelName: "gemini-3.8-flash",
            });
            latestHybridPayload = hybridOut;
            return {
              ...hybridOut.geminiBaseline,
              passed: hybridOut.hybridResult.passed,
              inspectionStatus: hybridOut.hybridResult.status,
              summary:
                hybridOut.hybridResult.reasons?.join(" ") ||
                hybridOut.geminiBaseline.summary,
            };
          }
          return inspectVisualBuffer({
            buffer: cand.buffer,
            mimeType: cand.mimeType || "image/png",
            mediaType: "image",
            prompt,
            modelName: "gemini-3.8-flash",
          });
        },
        generateCandidateFn: async ({ previousCandidate, inspection }) => {
          const findingsText = (inspection?.defects || [])
            .map((d) => `- ${d.category}: ${d.description}${d.recommendation ? ` (Fix: ${d.recommendation})` : ""}`)
            .join("\n");
          const complianceNote =
            inspection?.promptCompliance && !inspection.promptCompliance.compliant
              ? `\nPrompt compliance issue: ${inspection.promptCompliance.notes}`
              : "";
          const repairPrompt = `You are repairing an AI-generated image to fix quality defects and ensure prompt compliance.
Original Prompt: ${prompt}${styleInstruction}
Detected Issues to Fix:
${findingsText || inspection?.summary || "Fix visual artifacts and improve fidelity to the prompt."}${complianceNote}

Edit the attached image to resolve all listed issues while preserving the intended scene and composition.`;

          const repairRes = await model.generateContent({
            contents: [
              {
                role: "user",
                parts: [
                  {
                    inlineData: {
                      mimeType: previousCandidate.mimeType || "image/png",
                      data: previousCandidate.buffer.toString("base64"),
                    },
                  },
                  { text: repairPrompt },
                ],
              },
            ],
            generationConfig: {
              responseModalities: ["IMAGE", "TEXT"],
              imageConfig: { aspectRatio: aspectRatio || "1:1" },
            },
          });

          const repairParts = repairRes.response?.candidates?.[0]?.content?.parts || [];
          const repairedImgPart = repairParts.find((p) => p.inlineData);
          if (!repairedImgPart?.inlineData?.data) return null;

          return {
            buffer: Buffer.from(repairedImgPart.inlineData.data, "base64"),
            mimeType: repairedImgPart.inlineData.mimeType || "image/png",
            text: repairParts.find((p) => p.text)?.text || finalText,
            repairPrompt,
          };
        },
      });

      finalBuffer = qaResult.candidate.buffer;
      finalText = qaResult.candidate.text || finalText;
    } else {
      // Automatic single-pass visual inspection on every image generation
      try {
        if (primaryReferenceBuffer) {
          const hybridOut = await runHybridVisualInspection({
            generatedBuffer: finalBuffer,
            generatedMimeType: initialMimeType,
            referenceBuffer: primaryReferenceBuffer,
            prompt,
            modelName: "gemini-3.8-flash",
          });
          latestHybridPayload = hybridOut;
          qaResult = {
            inspection: {
              ...hybridOut.geminiBaseline,
              passed: hybridOut.hybridResult.passed,
              inspectionStatus: hybridOut.hybridResult.status,
              summary:
                hybridOut.hybridResult.reasons?.join(" ") ||
                hybridOut.geminiBaseline.summary,
            },
            qaStatus: hybridOut.hybridResult.status,
            approved: hybridOut.hybridResult.passed,
            repairAttempts: 0,
            recheckOutcome: hybridOut.hybridResult.passed ? "passed_initial" : "not_needed",
            repairStrategy: "none",
          };
        } else {
          const autoInspection = await inspectVisualBuffer({
            buffer: finalBuffer,
            mimeType: initialMimeType,
            mediaType: "image",
            prompt,
            modelName: "gemini-3.8-flash",
          });
          qaResult = {
            inspection: autoInspection,
            qaStatus: autoInspection.inspectionStatus,
            approved: autoInspection.passed,
            repairAttempts: 0,
            recheckOutcome: autoInspection.passed ? "passed_initial" : "not_needed",
            repairStrategy: "none",
          };
        }
      } catch (inspErr) {
        console.warn("Automatic image inspection failed:", inspErr.message);
      }
    }

    if (!fs.existsSync("uploads")) fs.mkdirSync("uploads", { recursive: true });
    tempGeneratedPath = `uploads/generated-${Date.now()}.png`;
    fs.writeFileSync(tempGeneratedPath, finalBuffer);

    const imageUrl = await uploadToCloudinary(tempGeneratedPath);
    safeUnlink(tempGeneratedPath);
    tempGeneratedPath = null;

    let drawingUrl = null;
    if (drawingImage.length > 0 && fs.existsSync(drawingImage[0].path)) {
      drawingUrl = await uploadToCloudinary(drawingImage[0].path);
      safeUnlink(drawingImage[0].path);
    }

    const uploadedImageUrls = [];
    if (uploadedImages.length > 0) {
      for (const img of uploadedImages) {
        if (fs.existsSync(img.path)) {
          const url = await uploadToCloudinary(img.path);
          uploadedImageUrls.push(url);
          safeUnlink(img.path);
        }
      }
    }

    let generatedProject = null;
    let savedAsset = null;
    const stableClientImageId = req.body.clientImageId || null;

    const qaMetadata = deepAnalysis
      ? {
          deepAnalysis: true,
          qaStatus: qaResult.qaStatus,
          qaApproved: qaResult.approved,
          repairAttempts: qaResult.repairAttempts,
          recheckOutcome: qaResult.recheckOutcome,
        }
      : { deepAnalysis: false };

    if (projectId) {
      try {
        const existingProject = await Project.findById(projectId);
        const liveBranchId = existingProject?.liveBranch || null;
        savedAsset = await ProjectAsset.create({
          project: projectId,
          branch: liveBranchId,
          user: req.user?.id || null,
          type: "image",
          subType: "generated",
          title: prompt.slice(0, 60),
          mediaUrl: imageUrl,
          model: modelName || "gemini-3.1-flash-image-preview",
          prompt,
          metadata: {
            aspectRatio,
            style,
            ...(uploadedImageUrls.length > 0 ? { referenceImageUrls: uploadedImageUrls } : {}),
            ...qaMetadata,
          },
        });
      } catch (err) {
        console.warn("Could not save asset to project:", err.message);
      }
    } else if (req.user?.id && createNewProject === "true") {
      generatedProject = await createGeneratedProject({
        userId: req.user.id,
        type: "image",
        prompt,
        title: prompt.slice(0, 60),
        mediaUrl: imageUrl,
        model: modelName || "gemini-3.1-flash-image-preview",
        metadata: { aspectRatio, style, ...qaMetadata },
        image: {
          parentId: null,
          uploadedImages: uploadedImageUrls,
          drawingImage: drawingUrl,
          modelName,
          aspectRatio,
          generatedAt: Date.now(),
          ...qaMetadata,
        },
      });
      savedAsset = generatedProject?.asset || null;
    }

    const resolvedAssetId = savedAsset?._id || null;
    const resolvedImageId =
      stableClientImageId ||
      generatedProject?.image?.id ||
      resolvedAssetId?.toString() ||
      `node-${Date.now()}`;
    const resolvedCommitId = generatedProject?.commit?._id || null;
    const resolvedVersion = generatedProject?.commit?.version || null;

    let report = null;
    if (qaResult) {
      await GenerationJob.create({
        project: projectId || generatedProject?.project?._id || null,
        user: req.user?.id || null,
        type: "image",
        model: modelName || "gemini-3.1-flash-image-preview",
        status: "completed",
        progress: 100,
        input: { prompt, aspectRatio, style, deepAnalysis },
        output: {
          imageUrl,
          qaStatus: qaResult.qaStatus,
          qaApproved: qaResult.approved,
          repairAttempts: qaResult.repairAttempts,
          recheckOutcome: qaResult.recheckOutcome,
        },
      });

      report = await persistImageDeepAnalysisReport({
        projectId: projectId || generatedProject?.project?._id || null,
        userId: req.user?.id || null,
        mediaUrl: imageUrl,
        prompt,
        modelName: "gemini-3.8-flash",
        assetId: resolvedAssetId,
        imageId: resolvedImageId,
        commitId: resolvedCommitId,
        version: resolvedVersion,
        referenceImageUrls: uploadedImageUrls,
        inspectionMethod: latestHybridPayload ? "hybrid" : "gemini_baseline",
        geminiBaseline: latestHybridPayload?.geminiBaseline || qaResult.inspection || null,
        dinov2Comparison: latestHybridPayload?.dinov2Comparison || null,
        hybridResult: latestHybridPayload?.hybridResult || null,
        qaResult,
      });

      if (savedAsset) {
        savedAsset.metadata = {
          ...(savedAsset.metadata || {}),
          reportId: report._id.toString(),
          imageId: resolvedImageId,
        };
        await savedAsset.save();
      }
    }

    return res.status(201).json({
      image: imageUrl,
      text: finalText,
      drawingImage: drawingUrl,
      uploadedImages: uploadedImageUrls,
      imageId: resolvedImageId,
      assetId: resolvedAssetId ? resolvedAssetId.toString() : null,
      project: generatedProject?.project || null,
      branch: generatedProject?.branch || null,
      commit: generatedProject?.commit || null,
      aspectRatio,
      modelName,
      deepAnalysis,
      ...(qaResult
        ? {
            qaStatus: qaResult.qaStatus,
            qaApproved: qaResult.approved,
            repairAttempts: qaResult.repairAttempts,
            recheckOutcome: qaResult.recheckOutcome,
            repairStrategy: qaResult.repairStrategy,
            reportId: report?._id?.toString() || null,
            report,
          }
        : {}),
    });
  } catch (error) {
    return res.status(500).json({
      message: error.message,
    });
  } finally {
    safeUnlink(tempGeneratedPath);
    for (const f of [...uploadedImages, ...previousImage, ...drawingImage]) {
      safeUnlink(f?.path);
    }
  }
};