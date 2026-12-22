/**
 * Scientific evaluation metrics calculator for Master's thesis experiments
 * comparing:
 * - Method A: Gemini-only visual defect inspection (baseline)
 * - Method B: DINOv2-only reference-based visual comparison
 * - Method C: Combined Gemini + DINOv2 hybrid inspection
 */

export const computeBoundingBoxIoU = (boxA, boxB) => {
  if (!boxA || !boxB) return null;
  const ax1 = Number(boxA.x);
  const ay1 = Number(boxA.y);
  const ax2 = ax1 + Number(boxA.width);
  const ay2 = ay1 + Number(boxA.height);

  const bx1 = Number(boxB.x);
  const by1 = Number(boxB.y);
  const bx2 = bx1 + Number(boxB.width);
  const by2 = by1 + Number(boxB.height);

  if ([ax1, ay1, ax2, ay2, bx1, by1, bx2, by2].some((v) => !Number.isFinite(v))) {
    return null;
  }

  const interX1 = Math.max(ax1, bx1);
  const interY1 = Math.max(ay1, by1);
  const interX2 = Math.min(ax2, bx2);
  const interY2 = Math.min(ay2, by2);

  const interW = Math.max(0, interX2 - interX1);
  const interH = Math.max(0, interY2 - interY1);
  const interArea = interW * interH;

  const areaA = Math.max(0, ax2 - ax1) * Math.max(0, ay2 - ay1);
  const areaB = Math.max(0, bx2 - bx1) * Math.max(0, by2 - by1);
  const unionArea = areaA + areaB - interArea;

  if (unionArea <= 0) return 0;
  return Number((interArea / unionArea).toFixed(4));
};

export const computeBinaryClassificationMetrics = (samples, totalDatasetCount = null) => {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  for (const s of samples) {
    const actual = Boolean(s.actual);
    const predicted = Boolean(s.predicted);
    if (actual && predicted) tp++;
    else if (!actual && predicted) fp++;
    else if (!actual && !predicted) tn++;
    else fn++;
  }

  const evaluatedSamples = tp + fp + tn + fn;
  const totalSamples = totalDatasetCount ?? evaluatedSamples;
  const unavailableSamples = Math.max(0, totalSamples - evaluatedSamples);
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1Score = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const accuracy = evaluatedSamples > 0 ? (tp + tn) / evaluatedSamples : 0;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;
  const fnr = fn + tp > 0 ? fn / (fn + tp) : 0;

  return {
    totalSamples,
    evaluatedSamples,
    unavailableSamples,
    confusionMatrix: { tp, fp, tn, fn },
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1Score: Number(f1Score.toFixed(4)),
    accuracy: Number(accuracy.toFixed(4)),
    falsePositiveRate: Number(fpr.toFixed(4)),
    falseNegativeRate: Number(fnr.toFixed(4)),
  };
};

const avgOrNull = (arr) =>
  arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(4)) : null;

const resolveBestIoU = (groundTruthBox, predictionObj) => {
  if (!groundTruthBox || !predictionObj) return null;
  const boxes = Array.isArray(predictionObj.predictedBoundingBoxes) && predictionObj.predictedBoundingBoxes.length > 0
    ? predictionObj.predictedBoundingBoxes
    : predictionObj.predictedBoundingBox
    ? [predictionObj.predictedBoundingBox]
    : [];

  let best = null;
  for (const box of boxes) {
    const iou = computeBoundingBoxIoU(groundTruthBox, box);
    if (iou !== null && (best === null || iou > best)) {
      best = iou;
    }
  }
  return best;
};

/**
 * Evaluate a manually labelled dataset array across all three approaches:
 * - Method A: Gemini-only visual defect inspection
 * - Method B: DINOv2-only reference-based similarity (using dinov2Threshold; no IoU computed)
 * - Method C: Combined Gemini + DINOv2 hybrid inspection
 *
 * Missing/failed predictions are tracked explicitly via evaluatedSamples & unavailableSamples
 * rather than being silently dropped.
 */
export const evaluateLabeledDataset = (dataset = [], options = {}) => {
  const dinov2Threshold = Number.isFinite(Number(options.dinov2Threshold))
    ? Number(options.dinov2Threshold)
    : 0.75;

  const geminiSamples = [];
  const dinov2Samples = [];
  const hybridSamples = [];
  const geminiIoUs = [];
  const hybridIoUs = [];

  const categoryBuckets = new Map();
  const agreementCounts = {
    agree: 0,
    disagree: 0,
    geminiOnlyOrUnavailable: 0,
  };
  let commonEvaluatedSamples = 0;

  const perSampleResults = [];

  for (let idx = 0; idx < dataset.length; idx++) {
    const item = dataset[idx];
    const sampleId = item.id || `sample-${idx + 1}`;
    const actual = Boolean(item.groundTruthHasDefect);
    const category = item.groundTruthCategory || "uncategorized";

    const hasGemini =
      item.geminiPrediction &&
      typeof item.geminiPrediction.hasDefect === "boolean" &&
      !item.geminiPrediction.error;
    const gemPred = hasGemini ? Boolean(item.geminiPrediction.hasDefect) : null;

    const sim =
      typeof item.dinov2Similarity === "number" && Number.isFinite(item.dinov2Similarity)
        ? item.dinov2Similarity
        : null;
    const dinov2Pred = sim !== null ? sim < dinov2Threshold : null;

    const hasExplicitHybridError = Boolean(item.hybridPrediction?.error);
    let hybPred = null;
    let hybStatus = item.hybridPrediction?.status || null;
    if (hasExplicitHybridError) {
      hybPred = null;
      hybStatus = item.hybridPrediction?.status || "FAIL";
    } else if (item.hybridPrediction && typeof item.hybridPrediction.hasDefect === "boolean") {
      hybPred = Boolean(item.hybridPrediction.hasDefect);
    } else if (!item.hybridPrediction && hasGemini) {
      hybPred = Boolean(gemPred || (dinov2Pred === true));
      if (!hybStatus) {
        hybStatus = gemPred ? "DEFECT_DETECTED" : dinov2Pred ? "PRODUCT_INCONSISTENCY" : "PASS";
      }
    }

    if (hasGemini) geminiSamples.push({ actual, predicted: gemPred });
    if (dinov2Pred !== null) dinov2Samples.push({ actual, predicted: dinov2Pred });
    if (hybPred !== null) hybridSamples.push({ actual, predicted: hybPred });

    if (hasGemini && dinov2Pred !== null && hybPred !== null) {
      commonEvaluatedSamples++;
      if (gemPred === dinov2Pred) agreementCounts.agree++;
      else agreementCounts.disagree++;
    } else {
      agreementCounts.geminiOnlyOrUnavailable++;
    }

    const geminiIoU = hasGemini ? resolveBestIoU(item.groundTruthBoundingBox, item.geminiPrediction) : null;
    const hybridIoU = hybPred !== null ? resolveBestIoU(item.groundTruthBoundingBox, item.hybridPrediction || item.geminiPrediction) : null;
    if (geminiIoU !== null) geminiIoUs.push(geminiIoU);
    if (hybridIoU !== null) hybridIoUs.push(hybridIoU);

    if (!categoryBuckets.has(category)) {
      categoryBuckets.set(category, { gemini: [], dinov2: [], hybrid: [], total: 0 });
    }
    const catBucket = categoryBuckets.get(category);
    catBucket.total++;
    if (hasGemini) catBucket.gemini.push({ actual, predicted: gemPred });
    if (dinov2Pred !== null) catBucket.dinov2.push({ actual, predicted: dinov2Pred });
    if (hybPred !== null) catBucket.hybrid.push({ actual, predicted: hybPred });

    const agreement =
      hasGemini && dinov2Pred !== null
        ? gemPred === dinov2Pred
          ? "agree"
          : "disagree"
        : "unavailable";

    const errors = [
      item.geminiPrediction?.error ? `gemini: ${item.geminiPrediction.error}` : null,
      item.dinov2Error ? `dinov2: ${item.dinov2Error}` : null,
      item.hybridPrediction?.error ? `hybrid: ${item.hybridPrediction.error}` : null,
    ].filter(Boolean);

    perSampleResults.push({
      id: sampleId,
      referenceId: item.referenceId || null,
      referenceImagePath: item.referenceImagePath || "",
      generatedImagePath: item.generatedImagePath || "",
      groundTruthHasDefect: actual,
      groundTruthCategory: category,
      geminiHasDefect: gemPred,
      dinov2Similarity: sim,
      dinov2HasDefect: dinov2Pred,
      hybridHasDefect: hybPred,
      hybridStatus: hybStatus,
      regionMode: item.regionMode || "full_image",
      agreement,
      geminiIoU,
      hybridIoU,
      inferenceError: errors.join("; ") || "",
    });
  }

  const perCategory = {};
  for (const [cat, bucket] of categoryBuckets.entries()) {
    perCategory[cat] = {
      totalSamples: bucket.total,
      methodA_geminiBaseline: computeBinaryClassificationMetrics(bucket.gemini, bucket.total),
      methodB_dinov2Only: computeBinaryClassificationMetrics(bucket.dinov2, bucket.total),
      methodC_hybrid: computeBinaryClassificationMetrics(bucket.hybrid, bucket.total),
    };
  }

  return {
    sampleCount: dataset.length,
    commonEvaluatedSamples,
    dinov2ThresholdUsed: dinov2Threshold,
    methodA_geminiBaseline: {
      ...computeBinaryClassificationMetrics(geminiSamples, dataset.length),
      meanIoU: avgOrNull(geminiIoUs),
      iouSampleCount: geminiIoUs.length,
    },
    methodB_dinov2Only: {
      ...computeBinaryClassificationMetrics(dinov2Samples, dataset.length),
      meanIoU: null, // DINOv2 does not independently produce defect bounding boxes
      iouSampleCount: 0,
    },
    methodC_hybrid: {
      ...computeBinaryClassificationMetrics(hybridSamples, dataset.length),
      meanIoU: avgOrNull(hybridIoUs),
      iouSampleCount: hybridIoUs.length,
    },
    perCategory,
    agreementSummary: agreementCounts,
    perSampleResults,
  };
};

/**
 * Sweep DINOv2 similarity thresholds on a separate validation dataset
 * to select the optimal threshold by maximizing F1-score (tie-breaking by accuracy, then lowest FPR).
 */
export const calibrateDinov2Threshold = (
  validationDataset = [],
  { min = 0.5, max = 0.95, step = 0.05 } = {}
) => {
  const sweep = [];
  let best = null;

  const stepsCount = Math.round((max - min) / step);
  for (let i = 0; i <= stepsCount; i++) {
    const threshold = Number((min + i * step).toFixed(4));
    const samples = [];
    for (const item of validationDataset) {
      if (typeof item.dinov2Similarity === "number" && Number.isFinite(item.dinov2Similarity)) {
        samples.push({
          actual: Boolean(item.groundTruthHasDefect),
          predicted: item.dinov2Similarity < threshold,
        });
      }
    }

    const metrics = computeBinaryClassificationMetrics(samples, validationDataset.length);
    const entry = {
      threshold,
      evaluatedSamples: metrics.evaluatedSamples,
      unavailableSamples: metrics.unavailableSamples,
      precision: metrics.precision,
      recall: metrics.recall,
      f1Score: metrics.f1Score,
      accuracy: metrics.accuracy,
      falsePositiveRate: metrics.falsePositiveRate,
      falseNegativeRate: metrics.falseNegativeRate,
    };
    sweep.push(entry);

    if (
      !best ||
      entry.f1Score > best.f1Score ||
      (entry.f1Score === best.f1Score && entry.accuracy > best.accuracy) ||
      (entry.f1Score === best.f1Score &&
        entry.accuracy === best.accuracy &&
        entry.falsePositiveRate < best.falsePositiveRate)
    ) {
      best = entry;
    }
  }

  return {
    selectionCriterion: "maximize_f1_score_on_validation_split",
    range: { min, max, step },
    validationSampleCount: validationDataset.length,
    selectedThreshold: best ? best.threshold : 0.75,
    selectedMetrics: best,
    sweep,
  };
};

/**
 * Verify that validation and test datasets do not share original product/reference identities.
 */
export const findSplitReferenceOverlap = (validationDataset = [], testDataset = []) => {
  const valRefs = new Set(
    validationDataset.map((d) => d.referenceId || d.referenceImagePath).filter(Boolean)
  );
  const overlaps = [];
  for (const item of testDataset) {
    const key = item.referenceId || item.referenceImagePath;
    if (key && valRefs.has(key)) {
      overlaps.push(key);
    }
  }
  return [...new Set(overlaps)];
};

const escapeCsv = (val) => {
  const str = String(val ?? "");
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

/**
 * Format per-sample evaluation rows as RFC-4180 CSV for thesis spreadsheets and statistical analysis.
 */
export const formatEvaluationCsv = (perSampleResults = []) => {
  const headers = [
    "id",
    "referenceId",
    "referenceImagePath",
    "generatedImagePath",
    "groundTruthHasDefect",
    "groundTruthCategory",
    "geminiHasDefect",
    "dinov2Similarity",
    "dinov2HasDefect",
    "hybridHasDefect",
    "hybridStatus",
    "regionMode",
    "agreement",
    "geminiIoU",
    "hybridIoU",
    "inferenceError",
  ];
  const lines = [headers.join(",")];
  for (const row of perSampleResults) {
    lines.push(headers.map((h) => escapeCsv(row[h])).join(","));
  }
  return lines.join("\n");
};
