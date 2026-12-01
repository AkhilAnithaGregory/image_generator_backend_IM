import mongoose from "mongoose";

const defectItemSchema = new mongoose.Schema(
  {
    category: {
      type: String,
      required: true,
      enum: [
        "scratch",
        "crack",
        "damage",
        "missing_object",
        "duplicate_component",
        "visual_inconsistency",
        "unusual_object",
        "distortion",
        "other",
      ],
    },
    description: {
      type: String,
      required: true,
    },
    severity: {
      type: String,
      enum: ["low", "medium", "high", "critical"],
      default: "medium",
    },
    confidence: {
      type: Number,
      min: 0,
      max: 1,
      default: 0.85,
    },
    boundingBox: {
      x: { type: Number, default: 0 },
      y: { type: Number, default: 0 },
      width: { type: Number, default: 0 },
      height: { type: Number, default: 0 },
    },
    timestamp: {
      type: Number, // In seconds for video frames
      default: null,
    },
    recommendation: {
      type: String,
      default: "",
    },
  },
  { _id: true }
);

const defectReportSchema = new mongoose.Schema(
  {
    project: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Project",
      required: false,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: false,
      index: true,
    },
    title: {
      type: String,
      default: "Inspection Report",
    },
    mediaUrl: {
      type: String,
      required: true,
    },
    mediaType: {
      type: String,
      enum: ["image", "video"],
      required: true,
    },
    prompt: {
      type: String,
      default: "Comprehensive visual defect inspection",
    },
    model: {
      type: String,
      default: "gemini-3.8-flash",
    },
    summary: {
      type: String,
      required: true,
    },
    inspectionStatus: {
      type: String,
      enum: ["PASS", "WARNING", "DEFECT_DETECTED", "FAIL"],
      default: "PASS",
    },
    defectCount: {
      type: Number,
      default: 0,
    },
    defectCategories: [
      {
        type: String,
      },
    ],
    defects: [defectItemSchema],
    recommendations: [
      {
        type: String,
      },
    ],
    finalAssessment: {
      type: String,
      required: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
  }
);

export default mongoose.model("DefectReport", defectReportSchema);

