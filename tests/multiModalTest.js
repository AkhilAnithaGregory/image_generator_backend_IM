import { MODEL_REGISTRY, getModelsByCategory, getModelById } from "../services/modelRegistry.js";

async function runTestSuite() {
  console.log("==================================================");
  console.log(" MULTI-MODAL AI PLATFORM VERIFICATION TEST SUITE  ");
  console.log("==================================================");

  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`[PASS] ${message}`);
      passed++;
    } else {
      console.error(`[FAIL] ${message}`);
      failed++;
    }
  }

  // 1. Model Registry Tests
  console.log("\n--- TEST GROUP 1: Centralized Model Registry ---");
  assert(MODEL_REGISTRY.length >= 20, `Registry contains ${MODEL_REGISTRY.length} models`);
  
  const imageModels = getModelsByCategory("image");
  assert(imageModels.length >= 7, `Image models category has ${imageModels.length} models`);
  assert(imageModels.some(m => m.id === "gemini-3.1-flash-image"), "Primary image model gemini-3.1-flash-image present");
  assert(imageModels.some(m => m.id === "gemini-3-pro-image"), "Premium model gemini-3-pro-image present");
  assert(imageModels.some(m => m.id === "gemini-2.5-flash-image"), "Legacy model gemini-2.5-flash-image present");

  const videoModels = getModelsByCategory("video");
  assert(videoModels.some(m => m.id === "gemini-omni-1.1-flash"), "Video model gemini-omni-1.1-flash present");
  assert(videoModels[0].apiProtocol === "interactions", "Video model specifies interactions protocol");

  const musicModels = getModelsByCategory("music");
  assert(musicModels.some(m => m.id === "lyria-3.5"), "Lyria music model lyria-3.5 present");
  assert(musicModels[0].modalities.includes("AUDIO"), "Music model has AUDIO modality");

  const ttsModels = getModelsByCategory("text-to-audio");
  assert(ttsModels.some(m => m.id === "gemini-3.8-flash-tts"), "Gemini TTS model gemini-3.8-flash-tts present");

  const reasoningModels = getModelsByCategory("reasoning");
  assert(reasoningModels.some(m => m.id === "gemini-3.8-flash"), "Gemini reasoning model gemini-3.8-flash present");

  // 2. Specialized models should NOT be exposed in general categories
  const specializedInImage = imageModels.some(m => m.id === "gemini-robotics-er-2-preview");
  assert(!specializedInImage, "Specialized robotics model is correctly excluded from image models");

  // 3. Model ID lookup
  const omni = getModelById("gemini-omni-1.1-flash");
  assert(omni && omni.category === "video", "getModelById returns correct model metadata");

  console.log("\n==================================================");
  console.log(` RESULTS: ${passed} passed, ${failed} failed`);
  console.log("==================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch(err => {
  console.error("Test execution error:", err);
  process.exit(1);
});

