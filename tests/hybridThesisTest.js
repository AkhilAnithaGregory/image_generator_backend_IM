import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import DefectReport from "../models/DefectReport.js";
import { cosineSimilarity, compareReferenceWithDinov2 } from "../services/dinov2Service.js";
import {
  combineGeminiAndDinov2,
  runHybridVisualInspection,
  resolveHybridThresholds,
} from "../services/hybridInspectionService.js";
import {
  computeBoundingBoxIoU,
  evaluateLabeledDataset,
  calibrateDinov2Threshold,
  findSplitReferenceOverlap,
} from "../services/evaluationService.js";
import { runThesisEvaluation, inferImageMimeType } from "../scripts/evaluateThesis.js";

test("1. DefectReport schema accepts PRODUCT_INCONSISTENCY and preserves existing enum statuses", async () => {
  const validStatuses = ["PASS", "WARNING", "DEFECT_DETECTED", "FAIL", "PRODUCT_INCONSISTENCY"];
  for (const status of validStatuses) {
    const doc = new DefectReport({
      mediaUrl: "https://example.com/gen.png",
      mediaType: "image",
      summary: "Test summary",
      inspectionStatus: status,
      finalAssessment: "Test assessment",
    });
    await assert.doesNotReject(() => doc.validate());
  }

  const invalidDoc = new DefectReport({
    mediaUrl: "https://example.com/gen.png",
    mediaType: "image",
    summary: "Test summary",
    inspectionStatus: "UNKNOWN_INVALID_STATUS",
    finalAssessment: "Test assessment",
  });
  await assert.rejects(() => invalidDoc.validate());
});

test("2. Cosine similarity computes exact dot-product normalization and rejects invalid vectors", () => {
  assert.equal(cosineSimilarity([1, 0, 0], [1, 0, 0]), 1);
  assert.equal(cosineSimilarity([1, 0, 0], [0, 1, 0]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(cosineSimilarity([], []), null);
  assert.equal(cosineSimilarity([1, 2], [1]), null);
});

test("3. DINOv2 comparison supports product_bbox cropping, full_image fallback, and unavailable provider", async () => {
  const refBuf = Buffer.from("ref-chair");
  const genBuf = Buffer.from("gen-chair");

  const fullImgRes = await compareReferenceWithDinov2({
    referenceBuffer: refBuf,
    generatedBuffer: genBuf,
    deps: {
      extractEmbedding: async ({ buffer }) => ({
        ok: true,
        provider: "mock_dinov2",
        embedding: buffer.equals(refBuf) ? [1, 0, 0] : [0.9, 0.43589, 0],
      }),
    },
  });

  assert.equal(fullImgRes.available, true);
  assert.equal(fullImgRes.regionMode, "full_image");
  assert.equal(fullImgRes.similarityScore, 0.9);

  const bboxRes = await compareReferenceWithDinov2({
    referenceBuffer: refBuf,
    generatedBuffer: genBuf,
    referenceCropBox: { x: 10, y: 10, width: 60, height: 70 },
    generatedCropBox: { x: 12, y: 15, width: 55, height: 65 },
    deps: {
      extractEmbedding: async () => ({
        ok: true,
        provider: "mock_dinov2",
        embedding: [0.5, 0.5, 0.5],
      }),
    },
  });
  assert.equal(bboxRes.regionMode, "product_bbox");
  assert.equal(bboxRes.similarityScore, 1);

  const unavailableRes = await compareReferenceWithDinov2({
    referenceBuffer: refBuf,
    generatedBuffer: genBuf,
    deps: {
      extractEmbedding: async () => ({
        ok: false,
        reason: "Mocked provider disabled",
      }),
    },
  });
  assert.equal(unavailableRes.available, false);
  assert.equal(unavailableRes.similarityScore, null);
});

test("4. Hybrid combination detects product inconsistency when Gemini passes but DINOv2 similarity is below threshold", () => {
  const geminiBaseline = {
    ok: true,
    passed: true,
    inspectionStatus: "PASS",
    summary: "Image looks photorealistic.",
  };
  const dinov2Comparison = {
    available: true,
    similarityScore: 0.52,
    regionMode: "product_bbox",
  };

  const hybrid = combineGeminiAndDinov2({ geminiBaseline, dinov2Comparison });
  assert.equal(hybrid.passed, false);
  assert.equal(hybrid.hasDefect, true);
  assert.equal(hybrid.status, "PRODUCT_INCONSISTENCY");
  assert.equal(hybrid.agreement, "disagree");
  assert.equal(hybrid.geminiStatus, "PASS");
  assert.equal(hybrid.dinov2Similarity, 0.52);
});

test("5. runHybridVisualInspection returns Method A, Method B DINOv2, and Hybrid independently", async () => {
  const refBuf = Buffer.from("ref-sofa");
  const genBuf = Buffer.from("gen-sofa");

  const result = await runHybridVisualInspection({
    generatedBuffer: genBuf,
    referenceBuffer: refBuf,
    prompt: "Modern green velvet sofa",
    deps: {
      geminiDeps: {
        callModel: async () =>
          JSON.stringify({
            summary: "Looks clean",
            inspectionStatus: "PASS",
            promptCompliance: { compliant: true, score: 0.95, notes: "Matches prompt" },
            defects: [],
            recommendations: [],
            finalAssessment: "Pass",
          }),
      },
      dinov2Deps: {
        extractEmbedding: async () => ({
          ok: true,
          provider: "mock_dinov2",
          embedding: [0.8, 0.6],
        }),
      },
    },
  });

  assert.equal(result.geminiBaseline.passed, true);
  assert.equal(result.dinov2Comparison.similarityScore, 1);
  assert.equal(result.hybridResult.passed, true);
  assert.equal(result.hybridResult.agreement, "agree");
});

test("6. Independent evaluation scores Gemini-only, DINOv2-only, and Hybrid on the same samples and handles missing predictions", () => {
  assert.equal(
    computeBoundingBoxIoU({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 10, height: 10 }),
    1
  );

  const dataset = [
    {
      id: "ex-1",
      referenceId: "chair-1",
      groundTruthHasDefect: true,
      groundTruthCategory: "missing_object",
      groundTruthBoundingBox: { x: 10, y: 10, width: 20, height: 20 },
      geminiPrediction: { hasDefect: false }, // FN for Gemini
      dinov2Similarity: 0.55, // < 0.75 -> TP for DINOv2
      hybridPrediction: {
        hasDefect: true,
        status: "PRODUCT_INCONSISTENCY",
        predictedBoundingBox: { x: 10, y: 10, width: 20, height: 20 },
      },
    },
    {
      id: "ex-2",
      referenceId: "chair-2",
      groundTruthHasDefect: true,
      groundTruthCategory: "distortion",
      geminiPrediction: { hasDefect: true }, // TP
      dinov2Similarity: 0.85, // >= 0.75 -> FN for DINOv2
      hybridPrediction: { hasDefect: true, status: "DEFECT_DETECTED" },
    },
    {
      id: "ex-3",
      referenceId: "table-1",
      groundTruthHasDefect: false,
      groundTruthCategory: "clean",
      geminiPrediction: { hasDefect: false }, // TN
      dinov2Similarity: 0.92, // TN
      hybridPrediction: { hasDefect: false, status: "PASS" },
    },
    {
      id: "ex-4",
      referenceId: "lamp-1",
      groundTruthHasDefect: false,
      groundTruthCategory: "clean",
      geminiPrediction: { hasDefect: null, error: "Timeout" }, // unavailable Gemini & Hybrid
      dinov2Similarity: null, // unavailable DINOv2
      dinov2Error: "Model unavailable",
    },
  ];

  const metrics = evaluateLabeledDataset(dataset, { dinov2Threshold: 0.75 });
  assert.equal(metrics.sampleCount, 4);
  assert.equal(metrics.commonEvaluatedSamples, 3);

  // Method A (Gemini): 3 evaluated, 1 unavailable; TP=1, FN=1, TN=1, FP=0 -> recall=0.5, fnr=0.5
  assert.equal(metrics.methodA_geminiBaseline.evaluatedSamples, 3);
  assert.equal(metrics.methodA_geminiBaseline.unavailableSamples, 1);
  assert.equal(metrics.methodA_geminiBaseline.recall, 0.5);
  assert.equal(metrics.methodA_geminiBaseline.falseNegativeRate, 0.5);

  // Method B (DINOv2 only): 3 evaluated, 1 unavailable; TP=1, FN=1, TN=1, FP=0; meanIoU MUST be null
  assert.equal(metrics.methodB_dinov2Only.evaluatedSamples, 3);
  assert.equal(metrics.methodB_dinov2Only.unavailableSamples, 1);
  assert.equal(metrics.methodB_dinov2Only.recall, 0.5);
  assert.equal(metrics.methodB_dinov2Only.meanIoU, null);
  assert.equal(metrics.methodB_dinov2Only.iouSampleCount, 0);

  // Method C (Hybrid): 3 evaluated; TP=2, FN=0, TN=1, FP=0 -> recall=1, precision=1, f1=1
  assert.equal(metrics.methodC_hybrid.evaluatedSamples, 3);
  assert.equal(metrics.methodC_hybrid.recall, 1);
  assert.equal(metrics.methodC_hybrid.f1Score, 1);
  assert.equal(metrics.methodC_hybrid.meanIoU, 1);

  assert.ok(metrics.perCategory.missing_object);
  assert.ok(metrics.perCategory.distortion);
  assert.equal(metrics.agreementSummary.disagree, 2);
  assert.equal(metrics.agreementSummary.agree, 1);
});

test("7. Threshold calibration uses validation split only and detects reference overlap", () => {
  const valDataset = [
    { id: "v1", referenceId: "ref-a", groundTruthHasDefect: true, dinov2Similarity: 0.62 },
    { id: "v2", referenceId: "ref-b", groundTruthHasDefect: true, dinov2Similarity: 0.78 },
    { id: "v3", referenceId: "ref-c", groundTruthHasDefect: false, dinov2Similarity: 0.88 },
    { id: "v4", referenceId: "ref-d", groundTruthHasDefect: false, dinov2Similarity: 0.93 },
  ];

  const cal = calibrateDinov2Threshold(valDataset, { min: 0.6, max: 0.9, step: 0.05 });
  assert.equal(cal.selectionCriterion, "maximize_f1_score_on_validation_split");
  assert.ok(cal.sweep.length >= 6);
  // At 0.80 or 0.85: v1,v2 (<0.80/0.85) are TP=2, v3,v4 (>=0.80/0.85) are TN=2 -> F1=1.0
  assert.ok(cal.selectedThreshold >= 0.8 && cal.selectedThreshold <= 0.85);
  assert.equal(cal.selectedMetrics.f1Score, 1);

  const testDatasetClean = [{ id: "t1", referenceId: "ref-z" }];
  assert.deepEqual(findSplitReferenceOverlap(valDataset, testDatasetClean), []);

  const testDatasetLeak = [{ id: "t2", referenceId: "ref-b" }];
  assert.deepEqual(findSplitReferenceOverlap(valDataset, testDatasetLeak), ["ref-b"]);
});

test("8. runThesisEvaluation runs mocked inference with product_bbox fallback and exports JSON & CSV", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexora-eval-"));
  const outJsonPath = path.join(tmpDir, "report.json");
  const outCsvPath = path.join(tmpDir, "results.csv");

  const valDataset = [
    {
      id: "val-1",
      referenceId: "prod-val-1",
      referenceImagePath: "ref1.png",
      generatedImagePath: "gen1.png",
      groundTruthHasDefect: true,
      groundTruthCategory: "missing_object",
    },
    {
      id: "val-2",
      referenceId: "prod-val-2",
      referenceImagePath: "ref2.png",
      generatedImagePath: "gen2.png",
      groundTruthHasDefect: false,
      groundTruthCategory: "clean",
    },
  ];

  const testDataset = [
    {
      id: "test-1",
      referenceId: "prod-test-1",
      referenceImagePath: "ref3.png",
      generatedImagePath: "gen3.png",
      groundTruthHasDefect: true,
      groundTruthCategory: "material_mismatch",
      referenceProductBox: { x: 10, y: 10, width: 50, height: 50 },
      generatedProductBox: { x: 12, y: 12, width: 48, height: 48 },
    },
    {
      id: "test-2",
      referenceId: "prod-test-2",
      referenceImagePath: "ref4.png",
      generatedImagePath: "gen4.png",
      groundTruthHasDefect: false,
      groundTruthCategory: "clean",
      // No product boxes -> should fall back to full_image
    },
  ];

  try {
    const report = await runThesisEvaluation({
      valDataset,
      testDataset,
      valDatasetPath: "val.json",
      testDatasetPath: "test.json",
      runInference: true,
      outJsonPath,
      outCsvPath,
      readFileFn: (p) => Buffer.from(`img-${p}`),
      inspectFn: async ({ generatedBuffer, referenceCropBox, generatedCropBox }) => {
        const isDefective =
          generatedBuffer.toString().includes("gen1") || generatedBuffer.toString().includes("gen3");
        const sim = isDefective ? 0.58 : 0.91;
        const regionMode = referenceCropBox && generatedCropBox ? "product_bbox" : "full_image";
        return {
          geminiBaseline: {
            ok: true,
            passed: true, // Gemini alone misses it in this test scenario
            inspectionStatus: "PASS",
            defects: [],
          },
          dinov2Comparison: {
            available: true,
            similarityScore: sim,
            regionMode,
          },
          hybridResult: {
            hasDefect: sim < 0.75,
            status: sim < 0.75 ? "PRODUCT_INCONSISTENCY" : "PASS",
          },
        };
      },
    });

    assert.equal(report.experimentConfig.geminiTemperature, 0);
    assert.equal(report.experimentConfig.regionComparisonMode, "mixed");
    assert.equal(report.perSampleResults[0].regionMode, "product_bbox");
    assert.equal(report.perSampleResults[1].regionMode, "full_image");
    assert.equal(report.summary.methodC_hybrid.f1Score, 1);
    assert.equal(report.summary.methodA_geminiBaseline.recall, 0);

    assert.ok(fs.existsSync(outJsonPath));
    assert.ok(fs.existsSync(outCsvPath));

    const parsedJson = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
    assert.equal(parsedJson.perSampleResults.length, 2);

    const csvLines = fs.readFileSync(outCsvPath, "utf8").trim().split("\n");
    assert.equal(csvLines.length, 3); // header + 2 rows
    assert.ok(csvLines[0].includes("dinov2Similarity"));
    assert.ok(csvLines[1].includes("product_bbox"));
    assert.ok(csvLines[2].includes("full_image"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("9. inferImageMimeType detects PNG, JPEG, and WebP and rejects unsupported formats", () => {
  assert.equal(inferImageMimeType("sample.png"), "image/png");
  assert.equal(inferImageMimeType("SAMPLE.JPG"), "image/jpeg");
  assert.equal(inferImageMimeType("photo.jpeg"), "image/jpeg");
  assert.equal(inferImageMimeType("render.webp"), "image/webp");
  assert.throws(() => inferImageMimeType("image.bmp"), /Unsupported image format/);
  assert.throws(() => inferImageMimeType("noext"), /Unsupported image format/);
});

test("10. Threshold boundary handling enforces borderline >= similarityThreshold and records calibrated thresholds", async () => {
  const clamped = resolveHybridThresholds({
    dinov2SimilarityThreshold: 0.9,
    dinov2BorderlineThreshold: 0.85,
  });
  assert.equal(clamped.similarityThreshold, 0.9);
  assert.equal(clamped.borderlineThreshold, 0.9);
  assert.equal(clamped.borderlineAdjusted, true);

  const borderlineHybrid = combineGeminiAndDinov2({
    geminiBaseline: { ok: true, passed: true, inspectionStatus: "PASS" },
    dinov2Comparison: { available: true, similarityScore: 0.8 },
    config: { dinov2SimilarityThreshold: 0.75, dinov2BorderlineThreshold: 0.85 },
  });
  assert.equal(borderlineHybrid.status, "WARNING");
  assert.equal(borderlineHybrid.requiresReview, true);
  assert.equal(borderlineHybrid.hasDefect, false);
  assert.equal(borderlineHybrid.passed, false);

  const valDataset = [
    { id: "v1", referenceId: "r1", groundTruthHasDefect: true, dinov2Similarity: 0.82 },
    { id: "v2", referenceId: "r2", groundTruthHasDefect: false, dinov2Similarity: 0.95 },
  ];
  const testDataset = [
    {
      id: "t1",
      referenceId: "r3",
      groundTruthHasDefect: false,
      geminiPrediction: { hasDefect: false },
      dinov2Similarity: 0.88,
    },
  ];
  const report = await runThesisEvaluation({
    valDataset,
    testDataset,
    minThreshold: 0.85,
    maxThreshold: 0.9,
    step: 0.05,
    borderlineThreshold: 0.85,
  });
  assert.ok(report.experimentConfig.dinov2SimilarityThreshold >= 0.85);
  assert.ok(
    report.experimentConfig.borderlineThreshold >= report.experimentConfig.dinov2SimilarityThreshold
  );
  assert.equal(
    report.calibration.effectiveBorderlineThreshold,
    report.experimentConfig.borderlineThreshold
  );
});

test("11. Configurable model selection and MIME types are passed to inference and recorded in metadata", async () => {
  const seenCalls = [];
  const testDataset = [
    {
      id: "m1",
      referenceId: "ref-m1",
      referenceImagePath: "ref1.jpg",
      generatedImagePath: "gen1.webp",
      groundTruthHasDefect: false,
    },
  ];

  const report = await runThesisEvaluation({
    testDataset,
    runInference: true,
    geminiModel: "gemini-2.5-flash",
    dinov2Model: "Xenova/dinov2-base",
    readFileFn: (p) => Buffer.from(`bytes-${p}`),
    inspectFn: async (params) => {
      seenCalls.push(params);
      return {
        geminiBaseline: { ok: true, passed: true, inspectionStatus: "PASS", defects: [] },
        dinov2Comparison: { available: true, similarityScore: 0.93, regionMode: "full_image" },
        hybridResult: { hasDefect: false, status: "PASS" },
      };
    },
  });

  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].modelName, "gemini-2.5-flash");
  assert.equal(seenCalls[0].dinov2ModelId, "Xenova/dinov2-base");
  assert.equal(seenCalls[0].referenceMimeType, "image/jpeg");
  assert.equal(seenCalls[0].generatedMimeType, "image/webp");
  assert.equal(report.experimentConfig.geminiModel, "gemini-2.5-flash");
  assert.equal(report.experimentConfig.dinov2Model, "Xenova/dinov2-base");
});

test("12. Explicit hybrid prediction error marks hybrid unavailable without reconstructing from Gemini/DINOv2", () => {
  const dataset = [
    {
      id: "h1",
      groundTruthHasDefect: true,
      geminiPrediction: { hasDefect: true },
      dinov2Similarity: 0.5,
      hybridPrediction: { hasDefect: false, error: "Hybrid combiner crashed" },
    },
    {
      id: "h2",
      groundTruthHasDefect: false,
      geminiPrediction: { hasDefect: false },
      dinov2Similarity: 0.92,
      hybridPrediction: { hasDefect: false, status: "PASS" },
    },
  ];

  const metrics = evaluateLabeledDataset(dataset, { dinov2Threshold: 0.75 });
  assert.equal(metrics.sampleCount, 2);
  assert.equal(metrics.methodA_geminiBaseline.evaluatedSamples, 2);
  assert.equal(metrics.methodA_geminiBaseline.unavailableSamples, 0);
  assert.equal(metrics.methodB_dinov2Only.evaluatedSamples, 2);
  assert.equal(metrics.methodB_dinov2Only.unavailableSamples, 0);
  assert.equal(metrics.methodC_hybrid.evaluatedSamples, 1);
  assert.equal(metrics.methodC_hybrid.unavailableSamples, 1);
  assert.equal(metrics.perSampleResults[0].hybridHasDefect, null);
  assert.ok(metrics.perSampleResults[0].inferenceError.includes("hybrid: Hybrid combiner crashed"));
});
