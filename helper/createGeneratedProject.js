import { randomBytes } from "crypto";
import Project from "../models/Project.js";
import Branch from "../models/Branch.js";
import Commit from "../models/Commit.js";
import ProjectAsset from "../models/ProjectAsset.js";

const typeLabels = {
  image: "Image",
  video: "Video",
  music: "Music",
  "text-to-audio": "Speech",
  "detect-error": "Inspection",
};

const makeProjectName = (type, prompt) => {
  const label = typeLabels[type] || "Generation";
  const subject = String(prompt || "")
    .replace(/[^a-zA-Z0-9\s-]/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 40);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = randomBytes(3).toString("hex");
  return `${label} - ${subject || "Untitled"} - ${timestamp}-${suffix}`;
};

export const createGeneratedProject = async ({
  userId,
  type,
  subType,
  prompt,
  title,
  mediaUrl,
  model,
  metadata = {},
  mediaType,
  image,
}) => {
  if (!userId) return null;

  const project = await Project.create({
    name: makeProjectName(type, prompt),
    type,
    owner: userId,
  });

  const branch = await Branch.create({
    name: "main",
    project: project._id,
    owner: userId,
    isMain: true,
  });

  project.liveBranch = branch._id;
  await project.save();

  const asset = await ProjectAsset.create({
    project: project._id,
    branch: branch._id,
    user: userId,
    type,
    subType: subType || (type === "detect-error" ? "report" : "generated"),
    title: title || makeProjectName(type, prompt),
    mediaUrl,
    model,
    prompt,
    metadata: { ...metadata, ...(mediaType ? { mediaType } : {}) },
  });

  const imageState = image
    ? {
        ...image,
        id: asset._id.toString(),
        src: mediaUrl,
        prompt,
      }
    : null;

  const commit = await Commit.create({
    project: project._id,
    branch: branch._id,
    createdBy: userId,
    version: 1,
    message: title || `${typeLabels[type] || "Generation"} created`,
    state: {
      images: imageState ? [imageState] : [],
      assets: [{ id: asset._id.toString(), type, mediaUrl, title: asset.title }],
    },
    generatedImage: type === "image" ? mediaUrl : "",
    prompt,
  });

  branch.version = 1;
  branch.latestCommit = commit._id;
  await branch.save();

  return { project, branch, asset, commit, image: imageState };
};
