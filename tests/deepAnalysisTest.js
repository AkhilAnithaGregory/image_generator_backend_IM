import test from "node:test";
import assert from "node:assert/strict";
import {
  parseBooleanFlag,
  parseStrictJsonResponse,
  inspectVisualBuffer,
  checkAudioSignalObjective,
  computeTranscriptSimilarity,
  inspectTTSAudio,
  inspectMusicAudio,
  runDeepAnalysisLoop,
  persistImageDeepAnalysisReport,
} from "../services/deepAnalysisService.js";
import { checkReportAccess } from "../controllers/inspectionController.js";

/**
 * Helper: build a minimal valid 16-bit mono PCM WAV buffer with a non-silent sine/square wave or silence.
 */
function createTestWavBuffer({ silent = false, durationSec = 0.5, sampleRate = 8000 } = {}) {
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);

  if (!silent) {
    for (let i = 0; i < numSamples; i++) {
      const sample = i % 20 < 10 ? 8000 : -8000;
      buffer.writeInt16LE(sample, 44 + i * 2);
    }
  }
  return buffer;
}

test("1. Deep Analysis flag defaults to OFF and parses booleans strictly", () => {
  assert.equal(parseBooleanFlag(undefined), false);
  assert.equal(parseBooleanFlag(false), false);
  assert.equal(parseBooleanFlag("false"), false);
  assert.equal(parseBooleanFlag(true), true);
  assert.equal(parseBooleanFlag("true"), true);
});

test("2. Malformed or missing inspection responses never produce a PASS fallback", async () => {
  assert.equal(parseStrictJsonResponse("").ok, false);
  assert.equal(parseStrictJsonResponse("not json at all").ok, false);
  assert.equal(parseStrictJsonResponse("[]").ok, false);

  const malformedResult = await inspectVisualBuffer({
    buffer: Buffer.from("fake-image-bytes"),
    mimeType: "image/png",
    mediaType: "image",
    prompt: "A red apple",
    deps: {
      callModel: async () => "Here is my review: looks great!",
    },
  });
  assert.equal(malformedResult.ok, false);
  assert.equal(malformedResult.passed, false);
  assert.equal(malformedResult.inspectionStatus, "FAIL");

  const missingStatusResult = await inspectVisualBuffer({
    buffer: Buffer.from("fake-image-bytes"),
    mimeType: "image/png",
    mediaType: "image",
    prompt: "A red apple",
    deps: {
      callModel: async () => JSON.stringify({ summary: "No status field" }),
    },
  });
  assert.equal(missingStatusResult.ok, false);
  assert.equal(missingStatusResult.passed, false);
  assert.equal(missingStatusResult.inspectionStatus, "FAIL");

  const errorResult = await inspectVisualBuffer({
    buffer: Buffer.from("fake-image-bytes"),
    mimeType: "image/png",
    mediaType: "image",
    prompt: "A red apple",
    deps: {
      callModel: async () => {
        throw new Error("Upstream timeout");
      },
    },
  });
  assert.equal(errorResult.ok, false);
  assert.equal(errorResult.passed, false);
  assert.equal(errorResult.inspectionStatus, "FAIL");
});

test("3. Deep Analysis ON approves passing initial candidate with 0 repair attempts", async () => {
  let repairCalled = 0;
  const initialCandidate = { buffer: Buffer.from("initial-good-img"), mimeType: "image/png" };

  const qaResult = await runDeepAnalysisLoop({
    initialCandidate,
    repairStrategy: "image_edit",
    maxRepairAttempts: 2,
    inspectCandidateFn: async () =>
      inspectVisualBuffer({
        buffer: initialCandidate.buffer,
        mimeType: "image/png",
        mediaType: "image",
        prompt: "A clean studio chair",
        deps: {
          callModel: async () =>
            JSON.stringify({
              summary: "Clean render, matches prompt.",
              inspectionStatus: "PASS",
              promptCompliance: { compliant: true, score: 0.98, notes: "Exact match" },
              defects: [],
              recommendations: [],
              finalAssessment: "Passed AI-assisted QA.",
            }),
        },
      }),
    generateCandidateFn: async () => {
      repairCalled++;
      return null;
    },
  });

  assert.equal(repairCalled, 0);
  assert.equal(qaResult.approved, true);
  assert.equal(qaResult.qaStatus, "PASS");
  assert.equal(qaResult.repairAttempts, 0);
  assert.equal(qaResult.recheckOutcome, "passed_initial");
  assert.equal(qaResult.candidate, initialCandidate);
});

test("4. Defect triggers repair and recheck; only passing repaired candidate is approved", async () => {
  const initialCandidate = { id: "v0", buffer: Buffer.from("defective-img"), mimeType: "image/png" };
  const repairedCandidate = { id: "v1", buffer: Buffer.from("repaired-img"), mimeType: "image/png" };

  let inspectCalls = 0;
  const qaResult = await runDeepAnalysisLoop({
    initialCandidate,
    repairStrategy: "image_edit",
    maxRepairAttempts: 2,
    inspectCandidateFn: async (cand) => {
      inspectCalls++;
      if (cand.id === "v0") {
        return {
          ok: true,
          passed: false,
          inspectionStatus: "DEFECT_DETECTED",
          summary: "Distorted leg detected",
          defects: [{ category: "distortion", description: "Bent chair leg", severity: "high" }],
          recommendations: ["Straighten front left leg"],
          finalAssessment: "Failed initial check",
        };
      }
      return {
        ok: true,
        passed: true,
        inspectionStatus: "PASS",
        summary: "Repaired leg looks clean",
        defects: [],
        recommendations: [],
        finalAssessment: "Passed after repair",
      };
    },
    generateCandidateFn: async ({ attempt }) => {
      assert.equal(attempt, 1);
      return repairedCandidate;
    },
  });

  assert.equal(inspectCalls, 2);
  assert.equal(qaResult.approved, true);
  assert.equal(qaResult.qaStatus, "PASS");
  assert.equal(qaResult.repairAttempts, 1);
  assert.equal(qaResult.recheckOutcome, "passed_after_repair");
  assert.equal(qaResult.candidate.id, "v1");
});

test("5. Exhausted repair attempts (max 2) never produce a false pass", async () => {
  const initialCandidate = { id: "v0", buffer: Buffer.from("orig-vid"), mimeType: "video/mp4" };
  let repairAttemptsMade = 0;

  const qaResult = await runDeepAnalysisLoop({
    initialCandidate,
    repairStrategy: "replacement_regeneration",
    maxRepairAttempts: 2,
    inspectCandidateFn: async () => ({
      ok: true,
      passed: false,
      inspectionStatus: "DEFECT_DETECTED",
      summary: "Persistent temporal flicker",
      defects: [{ category: "distortion", description: "Flicker artifact", severity: "high" }],
      recommendations: ["Stabilize motion"],
      finalAssessment: "Defects remain",
    }),
    generateCandidateFn: async ({ attempt }) => {
      repairAttemptsMade++;
      return { id: `v${attempt}`, buffer: Buffer.from(`attempt-${attempt}`), mimeType: "video/mp4" };
    },
  });

  assert.equal(repairAttemptsMade, 2);
  assert.equal(qaResult.repairAttempts, 2);
  assert.equal(qaResult.approved, false);
  assert.equal(qaResult.qaStatus, "FAIL");
  assert.equal(qaResult.recheckOutcome, "failed_after_repairs");
  assert.equal(qaResult.candidate.id, "v0"); // preserves original marked unapproved
});

test("6. Video inspection success and failure paths", async () => {
  const passRes = await inspectVisualBuffer({
    buffer: Buffer.from("video-bytes"),
    mimeType: "video/mp4",
    mediaType: "video",
    prompt: "Ocean waves at sunset",
    deps: {
      callModel: async () =>
        JSON.stringify({
          summary: "Smooth ocean waves matching prompt.",
          inspectionStatus: "PASS",
          promptCompliance: { compliant: true, score: 0.95, notes: "Matches sunset waves" },
          defects: [],
          recommendations: [],
          finalAssessment: "Passed video QA.",
        }),
    },
  });
  assert.equal(passRes.ok, true);
  assert.equal(passRes.passed, true);

  const failRes = await inspectVisualBuffer({
    buffer: Buffer.from("video-bytes"),
    mimeType: "video/mp4",
    mediaType: "video",
    prompt: "Ocean waves at sunset",
    deps: {
      callModel: async () =>
        JSON.stringify({
          summary: "Severe morphing artifacts.",
          inspectionStatus: "FAIL",
          promptCompliance: { compliant: false, score: 0.3, notes: "Shows desert instead" },
          defects: [{ category: "visual_inconsistency", description: "Wrong scene", severity: "critical" }],
          recommendations: ["Regenerate matching ocean sunset"],
          finalAssessment: "Failed video QA.",
        }),
    },
  });
  assert.equal(failRes.ok, true);
  assert.equal(failRes.passed, false);
  assert.equal(failRes.inspectionStatus, "FAIL");
});

test("7. Music objective signal checks and subjective alignment separation", async () => {
  const silentWav = createTestWavBuffer({ silent: true });
  const silentObjective = checkAudioSignalObjective(silentWav, "audio/wav");
  assert.equal(silentObjective.objectivePassed, false);
  assert.equal(silentObjective.isSilent, true);

  let modelCalled = false;
  const silentResult = await inspectMusicAudio({
    buffer: silentWav,
    mimeType: "audio/wav",
    prompt: "Upbeat synthwave",
    deps: {
      callModel: async () => {
        modelCalled = true;
        return "{}";
      },
    },
  });
  assert.equal(modelCalled, false);
  assert.equal(silentResult.passed, false);

  const validWav = createTestWavBuffer({ silent: false });
  const passMusic = await inspectMusicAudio({
    buffer: validWav,
    mimeType: "audio/wav",
    prompt: "Upbeat synthwave",
    genre: "Synthwave",
    mood: "Uplifting",
    deps: {
      callModel: async () =>
        JSON.stringify({
          technicalQualityOk: true,
          technicalIssues: [],
          musicalAlignmentOk: true,
          alignmentNotes: "Matches upbeat synthwave feel.",
          recommendations: [],
        }),
    },
  });
  assert.equal(passMusic.passed, true);
  assert.equal(passMusic.objectiveChecks.objectivePassed, true);
  assert.ok(passMusic.subjectiveAssessment.alignmentDisclaimer.includes("not guaranteed"));
});

test("8. TTS inspection compares transcript accounting for punctuation/case and catches mismatches", async () => {
  // Minor punctuation & casing differences should still score high
  const sim = computeTranscriptSimilarity(
    "Hello, World! Welcome to Vienna.",
    "hello world welcome to vienna"
  );
  assert.equal(sim, 1);

  const validWav = createTestWavBuffer({ silent: false });

  const passTts = await inspectTTSAudio({
    buffer: validWav,
    mimeType: "audio/wav",
    text: "Hello, World! Welcome to Vienna.",
    deps: {
      callModel: async () =>
        JSON.stringify({
          transcript: "hello world welcome to vienna",
          technicalQualityOk: true,
          technicalIssues: [],
          styleNotes: "Clear pacing",
          recommendations: [],
        }),
    },
  });
  assert.equal(passTts.passed, true);
  assert.equal(passTts.transcriptComparison.passed, true);

  const mismatchTts = await inspectTTSAudio({
    buffer: validWav,
    mimeType: "audio/wav",
    text: "Hello, World! Welcome to Vienna.",
    deps: {
      callModel: async () =>
        JSON.stringify({
          transcript: "completely unrelated words spoken here",
          technicalQualityOk: true,
          technicalIssues: [],
          styleNotes: "Wrong words",
          recommendations: [],
        }),
    },
  });
  assert.equal(mismatchTts.passed, false);
  assert.equal(mismatchTts.transcriptComparison.passed, false);
});

test("9. Every deeply analyzed image gets a persistent report linked to its exact version/asset", async () => {
  const createdDocs = [];
  const FakeDefectReport = {
    create: async (doc) => {
      const saved = { _id: "rep-123", ...doc };
      createdDocs.push(saved);
      return saved;
    },
  };

  const report = await persistImageDeepAnalysisReport({
    projectId: "proj-1",
    userId: "user-1",
    mediaUrl: "https://example.com/img.png",
    prompt: "Cyberpunk street",
    assetId: "asset-99",
    imageId: "node-99",
    commitId: "commit-5",
    version: 3,
    qaResult: {
      approved: false,
      qaStatus: "FAIL",
      repairAttempts: 2,
      recheckOutcome: "failed_after_repairs",
      repairStrategy: "image_edit",
      repairHistory: [{ attempt: 1, status: "FAIL" }, { attempt: 2, status: "FAIL" }],
      inspection: {
        inspectionStatus: "DEFECT_DETECTED",
        summary: "Extra finger artifact persisted",
        defects: [{ category: "duplicate_component", description: "Extra finger", severity: "high" }],
        recommendations: ["Regenerate hand"],
        finalAssessment: "Unapproved output",
      },
    },
    DefectReportModel: FakeDefectReport,
  });

  assert.equal(createdDocs.length, 1);
  assert.equal(report.source, "deep_analysis");
  assert.equal(report.deepAnalysis, true);
  assert.equal(report.qaApproved, false);
  assert.equal(report.imageId, "node-99");
  assert.equal(report.assetId, "asset-99");
  assert.equal(report.commitId, "commit-5");
  assert.equal(report.version, 3);
  assert.equal(report.repairAttempts, 2);
  assert.equal(report.recheckOutcome, "failed_after_repairs");
});

test("10. Version-tree report access check enforces user/project authorization", async () => {
  const missing = await checkReportAccess(null, "user-1");
  assert.equal(missing.status, 404);

  const userOnlyReport = { _id: "r1", project: null, user: "user-1" };
  const deniedUser = await checkReportAccess(userOnlyReport, "user-2");
  assert.equal(deniedUser.status, 403);

  const allowedUser = await checkReportAccess(userOnlyReport, "user-1");
  assert.equal(allowedUser.ok, true);

  const projectReport = { _id: "r2", project: "proj-1", user: "user-1" };
  const deniedProj = await checkReportAccess(projectReport, "user-2", async () => ({
    error: "Unauthorized",
  }));
  assert.equal(deniedProj.status, 403);

  const allowedProj = await checkReportAccess(projectReport, "user-2", async () => ({
    project: { _id: "proj-1" },
  }));
  assert.equal(allowedProj.ok, true);
});
