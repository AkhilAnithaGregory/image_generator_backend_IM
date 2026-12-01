import dotenv from "dotenv";
dotenv.config();
import { GoogleGenerativeAI } from "@google/generative-ai";

async function runLiveTests() {
  console.log("==================================================");
  console.log(" REAL AI INTEGRATION & MODEL CALL TEST SUITE      ");
  console.log("==================================================");

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("No GEMINI_API_KEY available.");
    process.exit(1);
  }

  const genAI = new GoogleGenerativeAI(apiKey);

  // 1. Text & Multimodal Reasoning (gemini-3.8-flash)
  console.log("\n1. Testing Prompt Enhancement via gemini-3.8-flash...");
  try {
    const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });
    const res = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: "Improve this image prompt: Cyberpunk samurai in rain." }] }],
    });
    const text = res.response.text();
    console.log("[PASS] Prompt enhancement returned text of length:", text.length);
  } catch (err) {
    console.error("[FAIL] Prompt enhancement error:", err.message);
  }

  // 2. TTS Voice Audio (gemini-3.8-flash-tts)
  console.log("\n2. Testing Neural Speech Synthesis via gemini-3.8-flash-tts...");
  try {
    const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash-tts" });
    const res = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: "Testing multi-modal text-to-audio synthesis." }] }],
      generationConfig: { responseModalities: ["AUDIO"] },
    });
    const parts = res.response?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find(p => p.inlineData);
    if (audioPart && audioPart.inlineData.data) {
      console.log(`[PASS] TTS generated valid audio: ${audioPart.inlineData.mimeType}, size: ${audioPart.inlineData.data.length} b64 chars`);
    } else {
      console.error("[FAIL] No inline audio data returned");
    }
  } catch (err) {
    console.error("[FAIL] TTS error:", err.message);
  }

  // 3. Music Generation (lyria-3.5)
  console.log("\n3. Testing Lyria Music Generation via lyria-3.5...");
  try {
    const model = genAI.getGenerativeModel({ model: "lyria-3.5" });
    const res = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: "[Genre: Lo-Fi] [Mood: Chill] Short relaxing guitar groove." }] }],
      generationConfig: { responseModalities: ["AUDIO"] },
    });
    const parts = res.response?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find(p => p.inlineData);
    if (audioPart && audioPart.inlineData.data) {
      console.log(`[PASS] Lyria generated music: ${audioPart.inlineData.mimeType}, size: ${audioPart.inlineData.data.length} b64 chars`);
    } else {
      console.error("[FAIL] No music audio returned");
    }
  } catch (err) {
    console.error("[FAIL] Lyria error:", err.message);
  }

  // 4. Video Generation Interactions API
  console.log("\n4. Testing Video Interactions endpoint for gemini-omni-1.1-flash...");
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/interactions?key=${apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "models/gemini-omni-1.1-flash",
        input: {
          type: "text",
          text: "A 4-second tranquil sunset timelapse over the ocean"
        }
      })
    });
    const data = await res.json();
    if (data.id && data.status) {
      console.log(`[PASS] Interactions API response: id=${data.id}, status=${data.status}, model=${data.model}`);
    } else {
      console.error("[FAIL] Video interactions error:", data);
    }
  } catch (err) {
    console.error("[FAIL] Video interactions test error:", err.message);
  }

  console.log("\n==================================================");
  console.log(" LIVE INTEGRATION VERIFICATION COMPLETE           ");
  console.log("==================================================");
}

runLiveTests().catch(err => {
  console.error("Live test failed:", err);
  process.exit(1);
});

