import { GoogleGenerativeAI } from "@google/generative-ai";
import DefectReport from "../models/DefectReport.js";

const VALID_DEFECT_CATEGORIES = new Set([
  "scratch",
  "crack",
  "damage",
  "missing_object",
  "duplicate_component",
  "visual_inconsistency",
  "unusual_object",
  "distortion",
  "other",
]);

const VALID_INSPECTION_STATUSES = new Set([
  "PASS",
  "WARNING",
  "DEFECT_DETECTED",
  "FAIL",
]);

const VALID_SEVERITIES = new Set(["low", "medium", "high", "critical"]);

export const parseBooleanFlag = (val) => val === true || val === "true" || val === 1 || val === "1";

/**
 * Strictly parse JSON from model text. Never returns a PASS fallback on error.
 */
export const parseStrictJsonResponse = (rawText) => {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { ok: false, error: "Empty response from inspection model" };
  }

  try {
    const cleaned = rawText
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Inspection response is not a JSON object" };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, error: "Malformed JSON response from inspection model" };
  }
};

export const GEMINI_INSPECTION_PROMPT_VERSION = "visual-qa-v1";
export const GEMINI_INSPECTION_TEMPERATURE = 0;

const defaultCallModel = async ({ modelName, parts, temperature = GEMINI_INSPECTION_TEMPERATURE }) => {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured");
  }
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  const model = genAI.getGenerativeModel({ model: modelName });
  const result = await model.generateContent({
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature,
    },
  });
  return result.response?.text() || "";
};

/**
 * Inspect a generated image or video buffer for visual defects and prompt compliance.
 */
export const inspectVisualBuffer = async ({
  buffer,
  mimeType = "image/png",
  mediaType = "image",
  prompt = "",
  inspectionFocus = "",
  modelName = "gemini-3.8-flash",
  deps = {},
}) => {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return {
      ok: false,
      passed: false,
      inspectionStatus: "FAIL",
      summary: "Generated media buffer is empty or unreadable.",
      defects: [],
      defectCategories: [],
      recommendations: ["Regenerate the media output."],
      finalAssessment: "Inspection could not run because the generated media buffer was empty.",
      promptCompliance: { compliant: false, notes: "No media data to evaluate." },
      error: "Empty media buffer",
    };
  }

  const callModel = deps.callModel || defaultCallModel;

  const systemPrompt = `You are a certified AI quality assurance inspector evaluating a generated ${mediaType}.
Examine the attached ${mediaType} for BOTH:
1. Visual defects: scratches, cracks, fractures, physical damage, missing objects, duplicate/extra components (e.g., extra limbs/fingers/objects), visual inconsistencies, unnatural distortions, or rendering artifacts.
2. Prompt compliance: whether the generated ${mediaType} faithfully matches the user's requested prompt.

Requested Prompt: "${prompt}"
${inspectionFocus ? `Additional Inspection Focus: "${inspectionFocus}"` : ""}

CRITICAL: Respond ONLY in pure valid JSON with NO markdown fences and NO extra text:
{
  "summary": "Concise overview of visual quality and prompt compliance",
  "inspectionStatus": "PASS" | "WARNING" | "DEFECT_DETECTED" | "FAIL",
  "promptCompliance": {
    "compliant": true | false,
    "score": 0.0 to 1.0,
    "notes": "How well the output matches the prompt"
  },
  "defectCount": 0,
  "defectCategories": ["distortion"],
  "defects": [
    {
      "category": "scratch" | "crack" | "damage" | "missing_object" | "duplicate_component" | "visual_inconsistency" | "unusual_object" | "distortion" | "other",
      "description": "Specific defect or prompt mismatch description",
      "severity": "low" | "medium" | "high" | "critical",
      "confidence": 0.0 to 1.0,
      "boundingBox": { "x": 10, "y": 10, "width": 20, "height": 20 },
      "timestamp": null,
      "recommendation": "Specific fix instruction"
    }
  ],
  "recommendations": ["Actionable fix 1"],
  "finalAssessment": "Overall QA conclusion"
}`;

  try {
    const responseText = await callModel({
      modelName,
      parts: [
        {
          inlineData: {
            mimeType,
            data: buffer.toString("base64"),
          },
        },
        { text: systemPrompt },
      ],
    });

    const parsedResult = parseStrictJsonResponse(responseText);
    if (!parsedResult.ok) {
      return {
        ok: false,
        passed: false,
        inspectionStatus: "FAIL",
        summary: parsedResult.error,
        defects: [],
        defectCategories: [],
        recommendations: ["Inspection model returned an invalid response; manual review required."],
        finalAssessment: `QA failed due to malformed model response: ${parsedResult.error}`,
        promptCompliance: { compliant: false, notes: "Evaluation malformed" },
        error: parsedResult.error,
      };
    }

    const raw = parsedResult.data;
    if (!VALID_INSPECTION_STATUSES.has(raw.inspectionStatus)) {
      return {
        ok: false,
        passed: false,
        inspectionStatus: "FAIL",
        summary: "Inspection response omitted a valid inspectionStatus.",
        defects: [],
        defectCategories: [],
        recommendations: ["Manual review required due to incomplete QA output."],
        finalAssessment: "Inspection response did not include a valid inspectionStatus.",
        promptCompliance: { compliant: false, notes: "Missing inspectionStatus" },
        error: "Invalid inspectionStatus",
      };
    }

    const defects = Array.isArray(raw.defects)
      ? raw.defects.map((d) => ({
          category: VALID_DEFECT_CATEGORIES.has(d?.category) ? d.category : "other",
          description: String(d?.description || "Detected visual issue"),
          severity: VALID_SEVERITIES.has(d?.severity) ? d.severity : "medium",
          confidence:
            typeof d?.confidence === "number" && d.confidence >= 0 && d.confidence <= 1
              ? d.confidence
              : 0.8,
          boundingBox:
            d?.boundingBox && typeof d.boundingBox === "object"
              ? {
                  x: Number(d.boundingBox.x) || 0,
                  y: Number(d.boundingBox.y) || 0,
                  width: Number(d.boundingBox.width) || 0,
                  height: Number(d.boundingBox.height) || 0,
                }
              : { x: 0, y: 0, width: 0, height: 0 },
          timestamp: d?.timestamp ?? null,
          recommendation: String(d?.recommendation || ""),
        }))
      : [];

    const promptCompliance =
      raw.promptCompliance && typeof raw.promptCompliance === "object"
        ? {
            compliant: Boolean(raw.promptCompliance.compliant),
            score:
              typeof raw.promptCompliance.score === "number"
                ? raw.promptCompliance.score
                : raw.promptCompliance.compliant
                ? 1
                : 0,
            notes: String(raw.promptCompliance.notes || ""),
          }
        : { compliant: raw.inspectionStatus === "PASS", score: raw.inspectionStatus === "PASS" ? 1 : 0, notes: "" };

    const passed =
      raw.inspectionStatus === "PASS" &&
      defects.length === 0 &&
      promptCompliance.compliant !== false;

    const effectiveStatus = passed
      ? "PASS"
      : raw.inspectionStatus === "PASS"
      ? "DEFECT_DETECTED"
      : raw.inspectionStatus;

    return {
      ok: true,
      passed,
      inspectionStatus: effectiveStatus,
      summary: String(raw.summary || "Visual inspection completed."),
      defects,
      defectCount: defects.length,
      defectCategories: Array.isArray(raw.defectCategories)
        ? raw.defectCategories.map(String)
        : [...new Set(defects.map((d) => d.category))],
      recommendations: Array.isArray(raw.recommendations) ? raw.recommendations.map(String) : [],
      finalAssessment: String(raw.finalAssessment || raw.summary || "Assessment completed."),
      promptCompliance,
    };
  } catch (err) {
    return {
      ok: false,
      passed: false,
      inspectionStatus: "FAIL",
      summary: `Inspection error: ${err.message}`,
      defects: [],
      defectCategories: [],
      recommendations: ["Retry inspection or review media manually."],
      finalAssessment: `AI inspection encountered an error: ${err.message}`,
      promptCompliance: { compliant: false, notes: "Inspection error" },
      error: err.message,
    };
  }
};

/**
 * Pure objective signal checks for audio buffers (WAV / MP3).
 * Kept strictly separate from subjective AI judgments.
 */
export const checkAudioSignalObjective = (buffer, mimeType = "audio/wav") => {
  const issues = [];
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length < 128) {
    return {
      validFormat: false,
      byteLength: buffer ? buffer.length : 0,
      estimatedDurationSec: 0,
      rmsLevel: 0,
      peakAmplitude: 0,
      isSilent: true,
      objectivePassed: false,
      issues: ["Audio buffer is missing or too small to contain valid audio"],
    };
  }

  const isWavHeader =
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WAVE";

  const isMp3Header =
    buffer.subarray(0, 3).toString("ascii") === "ID3" ||
    (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);

  let validFormat = isWavHeader || isMp3Header;
  let estimatedDurationSec = 0;
  let rmsLevel = null;
  let peakAmplitude = null;
  let isSilent = false;

  if (!validFormat && !mimeType.includes("wav") && !mimeType.includes("mpeg") && !mimeType.includes("mp3")) {
    issues.push("Unrecognized audio container format");
  }

  if (isWavHeader && buffer.length >= 44) {
    const channels = buffer.readUInt16LE(22) || 1;
    const sampleRate = buffer.readUInt32LE(24) || 24000;
    const bitsPerSample = buffer.readUInt16LE(34) || 16;

    // Locate 'data' chunk
    let offset = 12;
    let dataOffset = 44;
    let dataSize = buffer.length - 44;
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = buffer.readUInt32LE(offset + 4);
      if (chunkId === "data") {
        dataOffset = offset + 8;
        dataSize = Math.min(chunkSize, buffer.length - dataOffset);
        break;
      }
      offset += 8 + chunkSize;
    }

    const bytesPerSample = Math.max(1, bitsPerSample / 8);
    const totalSamples = Math.floor(dataSize / (bytesPerSample * channels));
    estimatedDurationSec = Number((totalSamples / sampleRate).toFixed(2));

    if (bitsPerSample === 16 && dataSize >= 2) {
      let sumSquares = 0;
      let peak = 0;
      let count = 0;
      for (let i = dataOffset; i + 1 < dataOffset + dataSize; i += 2) {
        const sample = buffer.readInt16LE(i) / 32768;
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
        sumSquares += sample * sample;
        count++;
      }
      rmsLevel = count > 0 ? Number(Math.sqrt(sumSquares / count).toFixed(4)) : 0;
      peakAmplitude = Number(peak.toFixed(4));
      isSilent = rmsLevel < 0.002;
      if (isSilent) issues.push("Audio signal is effectively silent (RMS below threshold)");
      if (estimatedDurationSec < 0.2) issues.push("Audio duration is unexpectedly short (< 0.2s)");
    }
  } else if (isMp3Header) {
    // Rough estimate assuming ~128kbps
    estimatedDurationSec = Number((buffer.length / 16000).toFixed(2));
    if (buffer.length < 1024) {
      issues.push("MP3 payload is too small to represent valid audio");
    }
  } else if (!validFormat) {
    issues.push("Missing valid WAV or MP3 header");
  }

  const objectivePassed = validFormat && issues.length === 0;

  return {
    validFormat,
    byteLength: buffer.length,
    estimatedDurationSec,
    rmsLevel,
    peakAmplitude,
    isSilent,
    objectivePassed,
    issues,
  };
};

export const normalizeTranscriptText = (text = "") =>
  String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

export const computeTranscriptSimilarity = (expectedText = "", actualTranscript = "") => {
  const expectedWords = normalizeTranscriptText(expectedText).split(" ").filter(Boolean);
  const actualWords = normalizeTranscriptText(actualTranscript).split(" ").filter(Boolean);

  if (expectedWords.length === 0) return actualWords.length === 0 ? 1 : 0;
  if (actualWords.length === 0) return 0;

  const actualCounts = new Map();
  for (const w of actualWords) {
    actualCounts.set(w, (actualCounts.get(w) || 0) + 1);
  }

  let matched = 0;
  for (const w of expectedWords) {
    const count = actualCounts.get(w) || 0;
    if (count > 0) {
      matched++;
      actualCounts.set(w, count - 1);
    }
  }

  const recall = matched / expectedWords.length;
  const precision = matched / actualWords.length;
  if (recall + precision === 0) return 0;
  return Number(((2 * recall * precision) / (recall + precision)).toFixed(3));
};

/**
 * Inspect TTS output: separates objective signal checks from AI transcription + quality check.
 */
export const inspectTTSAudio = async ({
  buffer,
  mimeType = "audio/wav",
  text = "",
  voice = "Puck",
  language = "en-US",
  speechStyle = "Natural",
  modelName = "gemini-3.8-flash",
  deps = {},
}) => {
  const objectiveChecks = checkAudioSignalObjective(buffer, mimeType);
  if (!objectiveChecks.objectivePassed) {
    return {
      ok: true,
      passed: false,
      qaStatus: "FAIL",
      summary: `Objective audio check failed: ${objectiveChecks.issues.join("; ")}`,
      objectiveChecks,
      transcriptComparison: {
        expectedText: text,
        transcript: "",
        similarity: 0,
        passed: false,
        notes: "Skipped transcription because objective signal check failed.",
      },
      subjectiveAssessment: null,
      recommendations: objectiveChecks.issues,
    };
  }

  const callModel = deps.callModel || defaultCallModel;
  const promptText = `You are a speech QA engineer. Listen to the attached synthesized speech audio.
1. Transcribe the exact spoken words verbatim.
2. Assess technical audio quality (distortion, clipping, robotic artifacts, abrupt cutoff).
3. Compare against expected language (${language}), voice style (${voice}), and tone (${speechStyle}).

Respond ONLY in valid JSON (no markdown fences):
{
  "transcript": "verbatim spoken words",
  "technicalQualityOk": true | false,
  "technicalIssues": ["issue 1"],
  "styleNotes": "brief note on pacing/tone",
  "recommendations": ["recommendation 1"]
}`;

  try {
    const rawResponse = await callModel({
      modelName,
      parts: [
        {
          inlineData: {
            mimeType,
            data: buffer.toString("base64"),
          },
        },
        { text: promptText },
      ],
    });

    const parsed = parseStrictJsonResponse(rawResponse);
    if (!parsed.ok) {
      return {
        ok: false,
        passed: false,
        qaStatus: "FAIL",
        summary: parsed.error,
        objectiveChecks,
        transcriptComparison: {
          expectedText: text,
          transcript: "",
          similarity: 0,
          passed: false,
          notes: parsed.error,
        },
        subjectiveAssessment: null,
        recommendations: ["Manual audio review required; transcription response was malformed."],
        error: parsed.error,
      };
    }

    const data = parsed.data;
    if (typeof data.transcript !== "string" || typeof data.technicalQualityOk !== "boolean") {
      return {
        ok: false,
        passed: false,
        qaStatus: "FAIL",
        summary: "TTS inspection response omitted transcript or technicalQualityOk.",
        objectiveChecks,
        transcriptComparison: {
          expectedText: text,
          transcript: "",
          similarity: 0,
          passed: false,
          notes: "Incomplete inspection response.",
        },
        subjectiveAssessment: null,
        recommendations: ["Retry TTS QA check."],
        error: "Incomplete TTS QA response",
      };
    }

    const similarity = computeTranscriptSimilarity(text, data.transcript);
    const transcriptPassed = similarity >= 0.7;
    const passed = objectiveChecks.objectivePassed && data.technicalQualityOk && transcriptPassed;

    const recommendations = Array.isArray(data.recommendations)
      ? data.recommendations.map(String)
      : [];
    if (!transcriptPassed) {
      recommendations.push(
        `Transcript similarity (${Math.round(similarity * 100)}%) was below threshold; regenerate speech clearly.`
      );
    }

    return {
      ok: true,
      passed,
      qaStatus: passed ? "PASS" : "FAIL",
      summary: passed
        ? `AI-assisted TTS QA passed (${Math.round(similarity * 100)}% transcript match).`
        : `TTS QA flagged issues (transcript match: ${Math.round(similarity * 100)}%, technicalOk: ${data.technicalQualityOk}).`,
      objectiveChecks,
      transcriptComparison: {
        expectedText: text,
        transcript: data.transcript,
        similarity,
        passed: transcriptPassed,
        notes: transcriptPassed
          ? "Spoken transcript matches requested text (allowing minor punctuation/formatting differences)."
          : "Spoken transcript diverged from requested text.",
      },
      subjectiveAssessment: {
        technicalQualityOk: data.technicalQualityOk,
        technicalIssues: Array.isArray(data.technicalIssues) ? data.technicalIssues.map(String) : [],
        styleNotes: String(data.styleNotes || ""),
        disclaimer: "AI-assisted QA; does not guarantee detection of every pronunciation nuance.",
      },
      recommendations,
    };
  } catch (err) {
    return {
      ok: false,
      passed: false,
      qaStatus: "FAIL",
      summary: `TTS inspection error: ${err.message}`,
      objectiveChecks,
      transcriptComparison: {
        expectedText: text,
        transcript: "",
        similarity: 0,
        passed: false,
        notes: err.message,
      },
      subjectiveAssessment: null,
      recommendations: ["Retry TTS inspection."],
      error: err.message,
    };
  }
};

/**
 * Inspect Music output: separates objective signal checks from subjective musical assessment.
 */
export const inspectMusicAudio = async ({
  buffer,
  mimeType = "audio/mpeg",
  prompt = "",
  genre = "",
  mood = "",
  instruments = "",
  vocalOption = "instrumental",
  modelName = "gemini-3.8-flash",
  deps = {},
}) => {
  const objectiveChecks = checkAudioSignalObjective(buffer, mimeType);
  if (!objectiveChecks.objectivePassed) {
    return {
      ok: true,
      passed: false,
      qaStatus: "FAIL",
      summary: `Objective audio check failed: ${objectiveChecks.issues.join("; ")}`,
      objectiveChecks,
      subjectiveAssessment: null,
      recommendations: objectiveChecks.issues,
    };
  }

  const callModel = deps.callModel || defaultCallModel;
  const promptText = `You are an audio QA engineer. Evaluate the attached generated music track.
Requested settings:
- Description: ${prompt}
- Genre: ${genre}
- Mood: ${mood}
- Instruments: ${instruments}
- Vocal Option: ${vocalOption}

Evaluate:
1. Technical audio quality (glitches, severe distortion, abrupt cutoff, dead air).
2. Subjective alignment with the requested musical settings (note: subjective assessment only).

Respond ONLY in valid JSON (no markdown fences):
{
  "technicalQualityOk": true | false,
  "technicalIssues": ["issue 1"],
  "musicalAlignmentOk": true | false,
  "alignmentNotes": "brief subjective assessment",
  "recommendations": ["recommendation 1"]
}`;

  try {
    const rawResponse = await callModel({
      modelName,
      parts: [
        {
          inlineData: {
            mimeType,
            data: buffer.toString("base64"),
          },
        },
        { text: promptText },
      ],
    });

    const parsed = parseStrictJsonResponse(rawResponse);
    if (!parsed.ok) {
      return {
        ok: false,
        passed: false,
        qaStatus: "FAIL",
        summary: parsed.error,
        objectiveChecks,
        subjectiveAssessment: null,
        recommendations: ["Manual audio review required; inspection response was malformed."],
        error: parsed.error,
      };
    }

    const data = parsed.data;
    if (typeof data.technicalQualityOk !== "boolean") {
      return {
        ok: false,
        passed: false,
        qaStatus: "FAIL",
        summary: "Music inspection response omitted technicalQualityOk.",
        objectiveChecks,
        subjectiveAssessment: null,
        recommendations: ["Retry music QA check."],
        error: "Incomplete music QA response",
      };
    }

    const alignmentOk = data.musicalAlignmentOk !== false;
    const passed = objectiveChecks.objectivePassed && data.technicalQualityOk && alignmentOk;

    return {
      ok: true,
      passed,
      qaStatus: passed ? "PASS" : "FAIL",
      summary: passed
        ? "AI-assisted music QA passed technical checks and subjective alignment."
        : "Music QA flagged technical or alignment issues.",
      objectiveChecks,
      subjectiveAssessment: {
        technicalQualityOk: data.technicalQualityOk,
        technicalIssues: Array.isArray(data.technicalIssues) ? data.technicalIssues.map(String) : [],
        musicalAlignmentOk: alignmentOk,
        alignmentNotes: String(data.alignmentNotes || ""),
        alignmentDisclaimer: "Subjective AI assessment; musical alignment is not guaranteed.",
      },
      recommendations: Array.isArray(data.recommendations) ? data.recommendations.map(String) : [],
    };
  } catch (err) {
    return {
      ok: false,
      passed: false,
      qaStatus: "FAIL",
      summary: `Music inspection error: ${err.message}`,
      objectiveChecks,
      subjectiveAssessment: null,
      recommendations: ["Retry music inspection."],
      error: err.message,
    };
  }
};

/**
 * Synchronous QA + Repair + Recheck loop (at most maxRepairAttempts = 2).
 * Only approves a candidate after its inspection/recheck passes.
 */
export const runDeepAnalysisLoop = async ({
  initialCandidate,
  generateCandidateFn,
  inspectCandidateFn,
  repairStrategy = "replacement_regeneration",
  maxRepairAttempts = 2,
}) => {
  const repairHistory = [];
  const initialInspection = await inspectCandidateFn(initialCandidate);

  if (initialInspection?.ok && initialInspection?.passed) {
    return {
      approved: true,
      qaStatus: "PASS",
      candidate: initialCandidate,
      inspection: initialInspection,
      repairAttempts: 0,
      recheckOutcome: "passed_initial",
      repairStrategy,
      repairHistory,
    };
  }

  let currentCandidate = initialCandidate;
  let lastInspection = initialInspection;
  let attemptsMade = 0;

  for (let attempt = 1; attempt <= maxRepairAttempts; attempt++) {
    attemptsMade = attempt;
    let repairedCandidate = null;
    try {
      repairedCandidate = await generateCandidateFn({
        attempt,
        previousCandidate: currentCandidate,
        inspection: lastInspection,
      });
    } catch (err) {
      repairHistory.push({
        attempt,
        strategy: repairStrategy,
        promptUsed: "",
        status: "REPAIR_GENERATION_FAILED",
        defectCount: lastInspection?.defects?.length || 0,
        summary: err.message || "Repair generation failed",
      });
      continue;
    }

    if (!repairedCandidate) {
      repairHistory.push({
        attempt,
        strategy: repairStrategy,
        promptUsed: "",
        status: "REPAIR_GENERATION_EMPTY",
        defectCount: lastInspection?.defects?.length || 0,
        summary: "Repair attempt returned no candidate",
      });
      continue;
    }

    const recheck = await inspectCandidateFn(repairedCandidate);
    repairHistory.push({
      attempt,
      strategy: repairStrategy,
      promptUsed: repairedCandidate.repairPrompt || "",
      status: recheck?.ok && recheck?.passed ? "PASS" : recheck?.inspectionStatus || recheck?.qaStatus || "FAIL",
      defectCount: recheck?.defects?.length || 0,
      summary: recheck?.summary || "Recheck completed",
    });

    currentCandidate = repairedCandidate;
    lastInspection = recheck;

    if (recheck?.ok && recheck?.passed) {
      return {
        approved: true,
        qaStatus: "PASS",
        candidate: repairedCandidate,
        inspection: recheck,
        repairAttempts: attempt,
        recheckOutcome: "passed_after_repair",
        repairStrategy,
        repairHistory,
      };
    }
  }

  // Never mark unapproved/failed/errored result as passed; preserve initial candidate marked unapproved
  const recheckOutcome =
    lastInspection?.ok === false ? "inspection_error" : "failed_after_repairs";

  return {
    approved: false,
    qaStatus: "FAIL",
    candidate: initialCandidate,
    inspection: lastInspection || initialInspection,
    repairAttempts: attemptsMade,
    recheckOutcome,
    repairStrategy,
    repairHistory,
  };
};

/**
 * Persist a DefectReport for every deeply analyzed image, linked by stable asset/image/commit/version IDs.
 */
export const persistImageDeepAnalysisReport = async ({
  projectId = null,
  userId = null,
  mediaUrl,
  prompt,
  modelName = "gemini-3.8-flash",
  assetId = null,
  imageId = null,
  commitId = null,
  version = null,
  referenceImageUrls = [],
  inspectionMethod = null,
  geminiBaseline = null,
  dinov2Comparison = null,
  hybridResult = null,
  qaResult,
  DefectReportModel = DefectReport,
}) => {
  const inspection = qaResult?.inspection || {};
  const finalStatus = qaResult?.approved
    ? "PASS"
    : inspection.inspectionStatus && inspection.inspectionStatus !== "PASS"
    ? inspection.inspectionStatus
    : "FAIL";

  const resolvedMethod =
    inspectionMethod || (dinov2Comparison || hybridResult ? "hybrid" : "gemini_baseline");

  const report = await DefectReportModel.create({
    project: projectId || null,
    user: userId || null,
    title: `Deep Analysis: ${finalStatus}${qaResult?.approved ? "" : " (Unapproved)"}`,
    mediaUrl,
    mediaType: "image",
    prompt: prompt || "Deep Analysis QA",
    model: modelName,
    summary: inspection.summary || "Deep Analysis completed.",
    inspectionStatus: finalStatus,
    defectCount: Array.isArray(inspection.defects) ? inspection.defects.length : 0,
    defectCategories: Array.isArray(inspection.defectCategories) ? inspection.defectCategories : [],
    defects: Array.isArray(inspection.defects) ? inspection.defects : [],
    recommendations: Array.isArray(inspection.recommendations) ? inspection.recommendations : [],
    finalAssessment:
      inspection.finalAssessment ||
      (qaResult?.approved
        ? "AI-assisted QA approved this image."
        : "AI-assisted QA did not approve this image."),
    source: "deep_analysis",
    deepAnalysis: true,
    qaApproved: Boolean(qaResult?.approved),
    assetId: assetId || null,
    imageId: imageId ? String(imageId) : null,
    commitId: commitId || null,
    version: version ?? null,
    repairAttempts: qaResult?.repairAttempts ?? 0,
    recheckOutcome: qaResult?.recheckOutcome || "not_needed",
    repairHistory: Array.isArray(qaResult?.repairHistory) ? qaResult.repairHistory : [],
    promptCompliance: inspection.promptCompliance || null,
    referenceImageUrls: Array.isArray(referenceImageUrls) ? referenceImageUrls : [],
    inspectionMethod: resolvedMethod,
    geminiBaseline: geminiBaseline || null,
    dinov2Comparison: dinov2Comparison || null,
    hybridResult: hybridResult || null,
    metadata: {
      boundingBoxFormat: "percent",
      repairStrategy: qaResult?.repairStrategy || "image_edit",
    },
  });

  return report;
};
