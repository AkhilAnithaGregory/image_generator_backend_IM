import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
dotenv.config();

import {
  GEMINI_INSPECTION_PROMPT_VERSION,
  GEMINI_INSPECTION_TEMPERATURE,
} from "../services/deepAnalysisService.js";
import { DEFAULT_DINOV2_MODEL } from "../services/dinov2Service.js";
import {
  DEFAULT_HYBRID_CONFIG,
  runHybridVisualInspection,
  combineGeminiAndDinov2,
  resolveHybridThresholds,
} from "../services/hybridInspectionService.js";
import {
  evaluateLabeledDataset,
  calibrateDinov2Threshold,
  findSplitReferenceOverlap,
  formatEvaluationCsv,
} from "../services/evaluationService.js";

const EXTENSION_MIME_MAP = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/**
 * Infer image MIME type from file extension. Throws explicitly on unsupported formats.
 */
export const inferImageMimeType = (filePath) => {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("Image file path is required to infer MIME type.");
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = EXTENSION_MIME_MAP[ext];
  if (!mime) {
    throw new Error(
      `Unsupported image format "${ext || "(none)"}" for "${filePath}". Supported formats: .png, .jpg, .jpeg, .webp.`
    );
  }
  return mime;
};

const getArgValue = (args, flag) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
};

const runDatasetInference = async ({
  dataset,
  threshold,
  borderlineThreshold,
  regionModeOption = "auto",
  geminiModel = "gemini-3.8-flash",
  dinov2Model = DEFAULT_DINOV2_MODEL,
  inspectFn = runHybridVisualInspection,
  readFileFn = (p) => fs.readFileSync(path.resolve(p)),
}) => {
  const evaluated = [];
  let inferenceFailures = 0;

  for (const entry of dataset) {
    const useCropBoxes =
      regionModeOption !== "full_image" &&
      Boolean(entry.referenceProductBox && entry.generatedProductBox);

    try {
      const generatedMimeType = inferImageMimeType(entry.generatedImagePath);
      const referenceMimeType = entry.referenceImagePath
        ? inferImageMimeType(entry.referenceImagePath)
        : "image/png";
      const genBuf = readFileFn(entry.generatedImagePath);
      const refBuf = entry.referenceImagePath ? readFileFn(entry.referenceImagePath) : null;

      const res = await inspectFn({
        generatedBuffer: genBuf,
        generatedMimeType,
        referenceBuffer: refBuf,
        referenceMimeType,
        prompt: entry.prompt || "Product image inspection",
        modelName: geminiModel,
        dinov2ModelId: dinov2Model,
        referenceCropBox: useCropBoxes ? entry.referenceProductBox : null,
        generatedCropBox: useCropBoxes ? entry.generatedProductBox : null,
        config: {
          ...DEFAULT_HYBRID_CONFIG,
          dinov2SimilarityThreshold: threshold,
          dinov2BorderlineThreshold: borderlineThreshold,
        },
      });

      const geminiError = res.geminiBaseline?.ok === false ? res.geminiBaseline.error || "Gemini inspection failed" : null;
      const dinov2Error =
        refBuf && res.dinov2Comparison && !res.dinov2Comparison.available
          ? res.dinov2Comparison.reason || "DINOv2 unavailable"
          : null;

      if (geminiError || dinov2Error) inferenceFailures++;

      const predictedBoxes = (res.geminiBaseline?.defects || [])
        .map((d) => d?.boundingBox)
        .filter((b) => b && (b.width > 0 || b.height > 0));

      evaluated.push({
        ...entry,
        regionMode: res.dinov2Comparison?.regionMode || "full_image",
        geminiPrediction: {
          hasDefect: !res.geminiBaseline?.passed,
          status: res.geminiBaseline?.inspectionStatus || "FAIL",
          predictedBoundingBox: predictedBoxes[0] || null,
          predictedBoundingBoxes: predictedBoxes,
          error: geminiError,
        },
        dinov2Similarity: res.dinov2Comparison?.similarityScore ?? null,
        dinov2Error,
        hybridPrediction: {
          hasDefect: res.hybridResult?.hasDefect,
          status: res.hybridResult?.status,
          predictedBoundingBox: predictedBoxes[0] || null,
          predictedBoundingBoxes: predictedBoxes,
          error: geminiError,
        },
      });
    } catch (err) {
      inferenceFailures++;
      evaluated.push({
        ...entry,
        regionMode: useCropBoxes ? "product_bbox" : "full_image",
        geminiPrediction: { hasDefect: null, error: err.message },
        dinov2Similarity: null,
        dinov2Error: err.message,
        hybridPrediction: { hasDefect: null, status: "FAIL", error: err.message },
      });
    }
  }

  return { evaluated, inferenceFailures };
};

export const runThesisEvaluation = async ({
  testDataset = [],
  valDataset = null,
  testDatasetPath = null,
  valDatasetPath = null,
  runInference = false,
  threshold = DEFAULT_HYBRID_CONFIG.dinov2SimilarityThreshold,
  borderlineThreshold = DEFAULT_HYBRID_CONFIG.dinov2BorderlineThreshold,
  minThreshold = 0.5,
  maxThreshold = 0.95,
  step = 0.05,
  regionModeOption = "auto",
  geminiModel = "gemini-3.8-flash",
  dinov2Model = DEFAULT_DINOV2_MODEL,
  outJsonPath = null,
  outCsvPath = null,
  inspectFn = runHybridVisualInspection,
  readFileFn = (p) => fs.readFileSync(path.resolve(p)),
} = {}) => {
  const initialThresholds = resolveHybridThresholds({
    dinov2SimilarityThreshold: threshold,
    dinov2BorderlineThreshold: borderlineThreshold,
  });

  let calibration = null;
  let activeThreshold = initialThresholds.similarityThreshold;
  let activeBorderlineThreshold = initialThresholds.borderlineThreshold;
  let totalFailures = 0;
  const splitWarnings = [];

  if (Array.isArray(valDataset) && valDataset.length > 0) {
    const overlaps = findSplitReferenceOverlap(valDataset, testDataset);
    if (overlaps.length > 0) {
      splitWarnings.push(
        `Warning: ${overlaps.length} reference ID(s) appear in both validation and test splits: ${overlaps.slice(0, 5).join(", ")}`
      );
    }

    let valPrepared = valDataset;
    if (runInference) {
      const valRun = await runDatasetInference({
        dataset: valDataset,
        threshold: activeThreshold,
        borderlineThreshold: activeBorderlineThreshold,
        regionModeOption,
        geminiModel,
        dinov2Model,
        inspectFn,
        readFileFn,
      });
      valPrepared = valRun.evaluated;
      totalFailures += valRun.inferenceFailures;
    }

    calibration = calibrateDinov2Threshold(valPrepared, {
      min: minThreshold,
      max: maxThreshold,
      step,
    });
    const calibratedThresholds = resolveHybridThresholds({
      dinov2SimilarityThreshold: calibration.selectedThreshold,
      dinov2BorderlineThreshold: borderlineThreshold,
    });
    activeThreshold = calibratedThresholds.similarityThreshold;
    activeBorderlineThreshold = calibratedThresholds.borderlineThreshold;
    calibration.effectiveBorderlineThreshold = activeBorderlineThreshold;
    calibration.borderlineAdjusted = calibratedThresholds.borderlineAdjusted;
  }

  let testPrepared = testDataset;
  if (runInference) {
    const testRun = await runDatasetInference({
      dataset: testDataset,
      threshold: activeThreshold,
      borderlineThreshold: activeBorderlineThreshold,
      regionModeOption,
      geminiModel,
      dinov2Model,
      inspectFn,
      readFileFn,
    });
    testPrepared = testRun.evaluated;
    totalFailures += testRun.inferenceFailures;
  } else {
    // Recompute hybrid predictions consistently with the active threshold if pre-recorded Gemini + DINOv2 exist
    testPrepared = testDataset.map((item) => {
      const regionMode =
        item.regionMode ||
        (regionModeOption !== "full_image" && item.referenceProductBox && item.generatedProductBox
          ? "product_bbox"
          : "full_image");

      if (
        item.geminiPrediction &&
        typeof item.geminiPrediction.hasDefect === "boolean" &&
        typeof item.dinov2Similarity === "number" &&
        !item.hybridPrediction
      ) {
        const hybrid = combineGeminiAndDinov2({
          geminiBaseline: {
            ok: !item.geminiPrediction.error,
            passed: !item.geminiPrediction.hasDefect,
            inspectionStatus: item.geminiPrediction.hasDefect ? "DEFECT_DETECTED" : "PASS",
          },
          dinov2Comparison: {
            available: true,
            similarityScore: item.dinov2Similarity,
            regionMode,
          },
          config: {
            ...DEFAULT_HYBRID_CONFIG,
            dinov2SimilarityThreshold: activeThreshold,
            dinov2BorderlineThreshold: activeBorderlineThreshold,
          },
        });
        return {
          ...item,
          regionMode,
          hybridPrediction: {
            hasDefect: hybrid.hasDefect,
            status: hybrid.status,
            predictedBoundingBox: item.geminiPrediction.predictedBoundingBox || null,
            predictedBoundingBoxes: item.geminiPrediction.predictedBoundingBoxes || [],
          },
        };
      }
      return { ...item, regionMode };
    });
  }

  const evaluation = evaluateLabeledDataset(testPrepared, {
    dinov2Threshold: activeThreshold,
  });

  const usedModes = [...new Set(evaluation.perSampleResults.map((r) => r.regionMode))];

  const fullReport = {
    experimentConfig: {
      timestamp: new Date().toISOString(),
      geminiModel,
      dinov2Model,
      geminiPromptVersion: GEMINI_INSPECTION_PROMPT_VERSION,
      geminiTemperature: GEMINI_INSPECTION_TEMPERATURE,
      dinov2SimilarityThreshold: activeThreshold,
      borderlineThreshold: activeBorderlineThreshold,
      hybridRuleVersion: DEFAULT_HYBRID_CONFIG.combinationRuleVersion,
      regionComparisonMode: usedModes.length === 1 ? usedModes[0] : "mixed",
      requestedRegionMode: regionModeOption,
      validationDatasetPath: valDatasetPath,
      testDatasetPath,
      evaluatedSamples: evaluation.sampleCount,
      commonEvaluatedSamples: evaluation.commonEvaluatedSamples,
      inferenceFailures: totalFailures,
      splitWarnings,
    },
    calibration,
    summary: {
      methodA_geminiBaseline: evaluation.methodA_geminiBaseline,
      methodB_dinov2Only: evaluation.methodB_dinov2Only,
      methodC_hybrid: evaluation.methodC_hybrid,
      perCategory: evaluation.perCategory,
      agreementSummary: evaluation.agreementSummary,
    },
    perSampleResults: evaluation.perSampleResults,
  };

  if (outJsonPath) {
    fs.mkdirSync(path.dirname(path.resolve(outJsonPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outJsonPath), JSON.stringify(fullReport, null, 2), "utf8");
  }

  if (outCsvPath) {
    fs.mkdirSync(path.dirname(path.resolve(outCsvPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outCsvPath), formatEvaluationCsv(evaluation.perSampleResults), "utf8");
  }

  return fullReport;
};

async function main() {
  const args = process.argv.slice(2);
  const testPath = getArgValue(args, "--test-dataset") || getArgValue(args, "--dataset");
  const valPath = getArgValue(args, "--val-dataset");
  const runInference = args.includes("--run-inference");
  const outJsonPath = getArgValue(args, "--out-json");
  const outCsvPath = getArgValue(args, "--out-csv");
  const regionModeOption = getArgValue(args, "--region-mode") || "auto";
  const geminiModel = getArgValue(args, "--gemini-model") || "gemini-3.8-flash";
  const dinov2Model = getArgValue(args, "--dinov2-model") || DEFAULT_DINOV2_MODEL;

  const thresholdArg = getArgValue(args, "--threshold");
  const minArg = getArgValue(args, "--min-threshold");
  const maxArg = getArgValue(args, "--max-threshold");
  const stepArg = getArgValue(args, "--step");

  if (!testPath) {
    console.error(
      "Usage: node scripts/evaluateThesis.js --test-dataset <test.json> [--val-dataset <val.json>] [--run-inference] [--gemini-model <id>] [--dinov2-model <id>] [--threshold 0.75] [--region-mode auto|full_image|product_bbox] [--out-json out.json] [--out-csv out.csv]"
    );
    process.exit(1);
  }

  const testDataset = JSON.parse(fs.readFileSync(path.resolve(testPath), "utf8"));
  if (!Array.isArray(testDataset)) {
    console.error("Test dataset JSON must be an array.");
    process.exit(1);
  }

  let valDataset = null;
  if (valPath) {
    valDataset = JSON.parse(fs.readFileSync(path.resolve(valPath), "utf8"));
    if (!Array.isArray(valDataset)) {
      console.error("Validation dataset JSON must be an array.");
      process.exit(1);
    }
  }

  const report = await runThesisEvaluation({
    testDataset,
    valDataset,
    testDatasetPath: testPath,
    valDatasetPath: valPath,
    runInference,
    threshold: thresholdArg ? Number(thresholdArg) : DEFAULT_HYBRID_CONFIG.dinov2SimilarityThreshold,
    minThreshold: minArg ? Number(minArg) : 0.5,
    maxThreshold: maxArg ? Number(maxArg) : 0.95,
    step: stepArg ? Number(stepArg) : 0.05,
    regionModeOption,
    geminiModel,
    dinov2Model,
    outJsonPath,
    outCsvPath,
  });

  console.log(JSON.stringify(report.summary, null, 2));
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  main().catch((err) => {
    console.error("Evaluation failed:", err.message);
    process.exit(1);
  });
}
