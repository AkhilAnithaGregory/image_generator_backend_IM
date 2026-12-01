import mongoose from "mongoose";

const projectAssetSchema = new mongoose.Schema(
  {
    project: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Project",
      required: true,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: false,
      index: true,
    },
    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: false,
    },
    // The modality category: image | video | music | text-to-audio | detect-error
    type: {
      type: String,
      required: true,
      enum: ["image", "video", "music", "text-to-audio", "detect-error"],
      index: true,
    },
    // Sub-type for granular categorization in the unified asset tree
    subType: {
      type: String,
      default: "generated", // generated | version | segment-edit | upload | report
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    mediaUrl: {
      type: String,
      required: true,
    },
    thumbnailUrl: {
      type: String,
      default: "",
    },
    model: {
      type: String,
      default: "",
    },
    prompt: {
      type: String,
      default: "",
    },
    version: {
      type: Number,
      default: 1,
    },
    parentAsset: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ProjectAsset",
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    status: {
      type: String,
      enum: ["completed", "processing", "failed"],
      default: "completed",
    },
  },
  {
    timestamps: true,
  }
);

export default mongoose.model("ProjectAsset", projectAssetSchema);

