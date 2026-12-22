export const DEFAULT_DINOV2_MODEL = process.env.DINOV2_MODEL || "Xenova/dinov2-small";

let cachedExtractorPromise = null;
let cachedExtractorModel = null;

/**
 * Compute cosine similarity between two numeric embedding vectors.
 * Returns null if vectors are invalid or mismatched in length.
 */
export const cosineSimilarity = (vecA, vecB) => {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return null;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = Number(vecA[i]);
    const b = Number(vecB[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }

  if (normA === 0 || normB === 0) return null;
  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number(Math.max(-1, Math.min(1, raw)).toFixed(4));
};

/**
 * Extract DINOv2 embedding via Hugging Face Inference API (when HF_TOKEN / HUGGINGFACE_API_KEY is set).
 */
const extractViaHuggingFaceApi = async ({ buffer, modelId = "facebook/dinov2-small" }) => {
  const token = process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY;
  if (!token) {
    return { ok: false, reason: "HF_TOKEN not configured" };
  }

  const endpoint = `https://router.huggingface.co/hf-inference/models/${modelId}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
    },
    body: buffer,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    return {
      ok: false,
      reason: `Hugging Face DINOv2 API returned ${response.status}: ${errText.slice(0, 120)}`,
    };
  }

  const data = await response.json();
  const embedding = Array.isArray(data) && Array.isArray(data[0]) ? data[0] : data;
  if (!Array.isArray(embedding) || embedding.length === 0) {
    return { ok: false, reason: "Hugging Face DINOv2 API returned unexpected embedding format" };
  }

  return { ok: true, embedding, provider: "huggingface_inference_api" };
};

/**
 * Lazily load and cache the local Node.js DINOv2 pipeline via @huggingface/transformers.
 */
const getNodeDinov2Extractor = async (modelId) => {
  if (!cachedExtractorPromise || cachedExtractorModel !== modelId) {
    cachedExtractorModel = modelId;
    cachedExtractorPromise = (async () => {
      const { pipeline } = await import("@huggingface/transformers");
      return pipeline("image-feature-extraction", modelId);
    })();
  }
  return cachedExtractorPromise;
};

/**
 * Extract DINOv2 embedding directly in Node.js using @huggingface/transformers (ONNX Runtime),
 * supporting optional normalized percentage bounding-box cropping via RawImage.crop().
 */
const extractViaNodeTransformers = async ({
  buffer,
  mimeType = "image/png",
  cropBox = null,
  modelId = DEFAULT_DINOV2_MODEL,
}) => {
  try {
    const { RawImage } = await import("@huggingface/transformers");
    const extractor = await getNodeDinov2Extractor(modelId);

    let image = await RawImage.fromBlob(new Blob([buffer], { type: mimeType }));

    if (cropBox && typeof cropBox === "object" && Number(cropBox.width) > 0 && Number(cropBox.height) > 0) {
      const w = image.width;
      const h = image.height;
      const left = Math.max(0, Math.floor((Number(cropBox.x || 0) / 100) * w));
      const top = Math.max(0, Math.floor((Number(cropBox.y || 0) / 100) * h));
      const right = Math.min(w, Math.floor(((Number(cropBox.x || 0) + Number(cropBox.width)) / 100) * w));
      const bottom = Math.min(h, Math.floor(((Number(cropBox.y || 0) + Number(cropBox.height)) / 100) * h));
      if (right > left && bottom > top) {
        image = await image.crop([left, top, right, bottom]);
      }
    }

    const output = await extractor(image, { pooling: "cls", normalize: true });
    const embedding = Array.from(output.data || []);
    if (embedding.length === 0) {
      return { ok: false, reason: "Node DINOv2 returned an empty embedding" };
    }

    return { ok: true, embedding, provider: "node_huggingface_transformers" };
  } catch (err) {
    return { ok: false, reason: `Node DINOv2 extraction failed: ${err.message}` };
  }
};

/**
 * Extract a DINOv2 embedding for a single image buffer.
 * Supports dependency injection (`deps.extractEmbedding`) for deterministic testing.
 */
export const extractDinov2Embedding = async ({
  buffer,
  mimeType = "image/png",
  cropBox = null,
  modelId = DEFAULT_DINOV2_MODEL,
  deps = {},
}) => {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, reason: "Empty image buffer" };
  }

  if (typeof deps.extractEmbedding === "function") {
    return deps.extractEmbedding({ buffer, mimeType, cropBox, modelId });
  }

  if (process.env.DINOV2_MODE !== "hf_api") {
    const nodeRes = await extractViaNodeTransformers({ buffer, mimeType, cropBox, modelId });
    if (nodeRes.ok) return nodeRes;
    if (!(process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY)) {
      return nodeRes;
    }
  }

  if (process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY) {
    const hfModelId = modelId.startsWith("Xenova/")
      ? modelId.replace("Xenova/", "facebook/")
      : modelId;
    return extractViaHuggingFaceApi({ buffer, modelId: hfModelId });
  }

  return {
    ok: false,
    reason: "DINOv2 extraction failed in Node.js and no HF_TOKEN fallback is configured.",
  };
};

/**
 * Compare an original reference product image and a generated product image using DINOv2 embeddings.
 * Keeps DINOv2 results strictly separate from Gemini baseline results and reports limitations transparently.
 */
export const compareReferenceWithDinov2 = async ({
  referenceBuffer,
  generatedBuffer,
  referenceMimeType = "image/png",
  generatedMimeType = "image/png",
  referenceCropBox = null,
  generatedCropBox = null,
  modelId = DEFAULT_DINOV2_MODEL,
  deps = {},
}) => {
  const limitations = [];
  const hasRefBox = Boolean(referenceCropBox && referenceCropBox.width > 0 && referenceCropBox.height > 0);
  const hasGenBox = Boolean(generatedCropBox && generatedCropBox.width > 0 && generatedCropBox.height > 0);
  const regionMode = hasRefBox && hasGenBox ? "product_bbox" : "full_image";

  if (regionMode === "full_image") {
    limitations.push(
      "Reliable product-region bounding boxes were not available for both images; comparing full images (background/scale differences may affect similarity)."
    );
  }
  if (process.env.DINOV2_MODE === "hf_api") {
    limitations.push(
      "Hugging Face Inference API receives the full image buffer without local bounding-box cropping."
    );
  }
  limitations.push(
    "Cosine similarity measures visual feature alignment and is not definitive proof that a product is defect-free or defective."
  );

  if (!referenceBuffer || !generatedBuffer) {
    return {
      available: false,
      modelId,
      regionMode,
      similarityScore: null,
      provider: null,
      reason: "Both reference and generated image buffers are required for DINOv2 comparison.",
      limitations,
    };
  }

  const [refEmb, genEmb] = await Promise.all([
    extractDinov2Embedding({
      buffer: referenceBuffer,
      mimeType: referenceMimeType,
      cropBox: referenceCropBox,
      modelId,
      deps,
    }),
    extractDinov2Embedding({
      buffer: generatedBuffer,
      mimeType: generatedMimeType,
      cropBox: generatedCropBox,
      modelId,
      deps,
    }),
  ]);

  if (!refEmb.ok || !genEmb.ok) {
    return {
      available: false,
      modelId,
      regionMode,
      similarityScore: null,
      provider: refEmb.provider || genEmb.provider || null,
      reason: !refEmb.ok ? refEmb.reason : genEmb.reason,
      limitations,
    };
  }

  const similarityScore = cosineSimilarity(refEmb.embedding, genEmb.embedding);
  if (similarityScore === null) {
    return {
      available: false,
      modelId,
      regionMode,
      similarityScore: null,
      provider: refEmb.provider || genEmb.provider || null,
      reason: "Failed to compute cosine similarity from extracted DINOv2 embeddings.",
      limitations,
    };
  }

  return {
    available: true,
    modelId,
    regionMode,
    similarityScore,
    provider: refEmb.provider || genEmb.provider || "node_dinov2",
    reason: null,
    limitations,
  };
};
