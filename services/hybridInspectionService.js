import { inspectVisualBuffer } from "./deepAnalysisService.js";
import { compareReferenceWithDinov2, DEFAULT_DINOV2_MODEL } from "./dinov2Service.js";

export const DEFAULT_HYBRID_CONFIG = {
  dinov2SimilarityThreshold: Number(process.env.DINOV2_SIMILARITY_THRESHOLD) || 0.75,
  dinov2BorderlineThreshold: Number(process.env.DINOV2_BORDERLINE_THRESHOLD) || 0.85,
  combinationRuleVersion: "hybrid-rule-v1",
};

/**
 * Resolve and validate hybrid thresholds so borderlineThreshold >= similarityThreshold.
 */
export const resolveHybridThresholds = (config = DEFAULT_HYBRID_CONFIG) => {
  const rawSim = Number(config?.dinov2SimilarityThreshold);
  const rawBorderline = Number(config?.dinov2BorderlineThreshold);
  const similarityThreshold = Number.isFinite(rawSim) ? rawSim : 0.75;
  const requestedBorderline = Number.isFinite(rawBorderline) ? rawBorderline : 0.85;
  const borderlineThreshold = Math.max(similarityThreshold, requestedBorderline);
  return {
    similarityThreshold,
    borderlineThreshold,
    borderlineAdjusted: borderlineThreshold !== requestedBorderline,
  };
};

/**
 * Combine Method A (Gemini baseline inspection) and Method B (DINOv2 reference similarity)
 * transparently using a configurable rule without arbitrary score averaging.
 */
export const combineGeminiAndDinov2 = ({
  geminiBaseline,
  dinov2Comparison,
  config = DEFAULT_HYBRID_CONFIG,
}) => {
  const { similarityThreshold: threshold, borderlineThreshold: borderline } =
    resolveHybridThresholds(config);
  const geminiFailed = !geminiBaseline?.ok || !geminiBaseline?.passed;
  const hasDinov2 = Boolean(dinov2Comparison?.available && typeof dinov2Comparison?.similarityScore === "number");
  const sim = hasDinov2 ? dinov2Comparison.similarityScore : null;

  const reasons = [];
  let status = "PASS";
  let hasDefect = false;
  let requiresReview = false;

  if (geminiFailed) {
    hasDefect = true;
    status = geminiBaseline?.inspectionStatus || "DEFECT_DETECTED";
    reasons.push(
      `Gemini baseline flagged issue (${status}): ${geminiBaseline?.summary || "visual defect or failed check"}`
    );
  }

  if (hasDinov2) {
    if (sim < threshold) {
      hasDefect = true;
      if (status === "PASS") status = "PRODUCT_INCONSISTENCY";
      reasons.push(
        `DINOv2 reference similarity (${sim}) is below threshold (${threshold}), indicating potential product identity, shape, or part inconsistency.`
      );
    } else if (sim < borderline && !geminiFailed) {
      requiresReview = true;
      if (status === "PASS") status = "WARNING";
      reasons.push(
        `DINOv2 reference similarity (${sim}) is in borderline range [${threshold}, ${borderline}); manual review advised.`
      );
    } else if (!geminiFailed) {
      reasons.push(`DINOv2 reference similarity (${sim}) meets threshold (${threshold}).`);
    }
  } else if (dinov2Comparison) {
    reasons.push(
      `DINOv2 comparison unavailable (${dinov2Comparison.reason || "not configured"}); hybrid verdict reflects Gemini baseline only.`
    );
  }

  const agreement =
    hasDinov2
      ? geminiFailed === (sim < threshold)
        ? "agree"
        : "disagree"
      : "gemini_only";

  return {
    method: "hybrid",
    ruleVersion: config.combinationRuleVersion || "hybrid-rule-v1",
    thresholds: {
      similarityThreshold: threshold,
      borderlineThreshold: borderline,
    },
    passed: !hasDefect && status === "PASS",
    hasDefect,
    status,
    requiresReview,
    agreement,
    geminiStatus: geminiBaseline?.inspectionStatus || "FAIL",
    dinov2Similarity: sim,
    reasons,
  };
};

/**
 * Run both Method A (Gemini baseline) and Method B (DINOv2 + Hybrid) on a generated image.
 * Keeps Method A completely independent and intact.
 */
export const runHybridVisualInspection = async ({
  generatedBuffer,
  generatedMimeType = "image/png",
  referenceBuffer = null,
  referenceMimeType = "image/png",
  prompt = "",
  inspectionFocus = "",
  modelName = "gemini-3.8-flash",
  dinov2ModelId = DEFAULT_DINOV2_MODEL,
  referenceCropBox = null,
  generatedCropBox = null,
  config = DEFAULT_HYBRID_CONFIG,
  deps = {},
}) => {
  // Method A: Existing Gemini baseline inspection (unchanged single-image baseline)
  const geminiBaseline = await inspectVisualBuffer({
    buffer: generatedBuffer,
    mimeType: generatedMimeType,
    mediaType: "image",
    prompt,
    inspectionFocus,
    modelName,
    deps: deps.geminiDeps || {},
  });

  // Method B: DINOv2 reference similarity (only when a reference image is provided)
  const dinov2Comparison = referenceBuffer
    ? await compareReferenceWithDinov2({
        referenceBuffer,
        generatedBuffer,
        referenceMimeType,
        generatedMimeType,
        referenceCropBox,
        generatedCropBox,
        modelId: dinov2ModelId,
        deps: deps.dinov2Deps || {},
      })
    : null;

  const hybridResult = combineGeminiAndDinov2({
    geminiBaseline,
    dinov2Comparison,
    config,
  });

  return {
    geminiBaseline,
    dinov2Comparison,
    hybridResult,
  };
};
