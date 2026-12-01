import { GoogleGenerativeAI } from "@google/generative-ai";
import { MODEL_REGISTRY, getModelsByCategory, getModelById } from "../services/modelRegistry.js";

export const getModels = async (req, res) => {
  try {
    const { category } = req.query;
    const models = getModelsByCategory(category);
    return res.status(200).json({
      success: true,
      count: models.length,
      models,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const getModelDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const model = getModelById(id);
    if (!model) {
      return res.status(404).json({ message: "Model not found in registry" });
    }
    return res.status(200).json({
      success: true,
      model,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const enhancePrompt = async (req, res) => {
  try {
    const { prompt, modality = "image", style = "" } = req.body;

    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ message: "Prompt is required" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ message: "GEMINI_API_KEY not configured" });
    }

    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const reasoningModel = genAI.getGenerativeModel({
      model: "gemini-3.8-flash",
    });

    let systemInstructions = "";
    if (modality === "image") {
      systemInstructions = `You are a world-class prompt engineer for state-of-the-art AI image generation models.
Transform the following rough user concept into an extraordinarily vivid, high-fidelity prompt.
Include specific details on: subject anatomy, focal composition, lighting (direction, color temperature, bounce), visual hierarchy, atmosphere, fine surface textures, depth of field, and camera lens characteristics.
${style ? `Ensure the prompt strictly integrates the visual style: "${style}".` : ""}
CRITICAL RULE: Return ONLY the enhanced prompt text directly without quotes, markdown headers, preamble, or conversational fluff.`;
    } else if (modality === "video") {
      systemInstructions = `You are an elite cinematic director and video prompt specialist for AI video generation models.
Transform the user prompt into a dynamic, temporally coherent video prompt.
Detail camera motion (e.g. pan, dolly, crane, tracking shot), subject motion, pacing, lighting evolution, depth, and atmospheric ambience.
Return ONLY the final video prompt text directly with no preamble.`;
    } else if (modality === "music") {
      systemInstructions = `You are an expert music producer and sound architect for AI music synthesis models (Lyria).
Enhance the user's music idea into a detailed musical prompt covering genre, BPM tempo, key, instrumentation (bassline, lead synths/guitars, rhythm section), dynamic arrangement, mood, and production characteristics (reverb, mastering feel).
Return ONLY the enhanced music generation prompt.`;
    } else {
      systemInstructions = `You are an AI text and speech enhancement specialist. Polish the input into clear, natural, and expressive phrasing ideal for neural speech synthesis.
Return ONLY the enhanced text.`;
    }

    const result = await reasoningModel.generateContent({
      contents: [
        {
          role: "user",
          parts: [
            { text: `${systemInstructions}\n\nUSER PROMPT:\n${prompt}` },
          ],
        },
      ],
    });

    const enhanced = result.response?.text()?.trim() || prompt;

    return res.status(200).json({
      success: true,
      originalPrompt: prompt,
      enhancedPrompt: enhanced,
    });
  } catch (error) {
    console.error("Prompt enhancement error:", error);
    return res.status(500).json({
      message: error.message || "Failed to enhance prompt",
    });
  }
};

