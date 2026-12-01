import ProjectAsset from "../models/ProjectAsset.js";
import Commit from "../models/Commit.js";
import { checkProjectAccess } from "../helper/projectHelper.js";

export const getProjectAssets = async (req, res) => {
  try {
    const { projectId } = req.params;
    const { error } = await checkProjectAccess(projectId, req.user.id);
    if (error) return res.status(403).json({ message: error });

    // Fetch all project assets from ProjectAsset collection
    const assets = await ProjectAsset.find({ project: projectId })
      .populate("branch", "name")
      .sort({ createdAt: -1 });

    // Also fetch commits from the active/live branches of this project to include existing generated images
    const commits = await Commit.find({ project: projectId })
      .populate("branch", "name")
      .sort({ version: -1 });

    // Combine into hierarchical tree structure
    const tree = {
      imageGeneration: {
        generatedImages: [],
        imageVersions: [],
        segmentEdits: [],
      },
      videoGeneration: {
        generatedVideos: [],
      },
      musicGeneration: {
        generatedMusic: [],
      },
      textToAudio: {
        generatedAudio: [],
      },
      detectError: {
        inspectionReports: [],
        uploadedImages: [],
        uploadedVideos: [],
      },
    };

    // Populate from commits (preserving existing image generator history!)
    commits.forEach((commit) => {
      if (commit.generatedImage) {
        tree.imageGeneration.generatedImages.push({
          id: commit._id.toString(),
          title: commit.prompt ? `v${commit.version}: ${commit.prompt.slice(0, 30)}` : `Image v${commit.version}`,
          mediaUrl: commit.generatedImage,
          version: commit.version,
          prompt: commit.prompt,
          type: "image",
          subType: "generated",
          createdAt: commit.createdAt,
          branch: commit.branch?.name || "main",
          isCommit: true,
        });
      }
    });

    // Populate from ProjectAsset collection
    assets.forEach((asset) => {
      const assetItem = {
        id: asset._id.toString(),
        title: asset.title,
        mediaUrl: asset.mediaUrl,
        thumbnailUrl: asset.thumbnailUrl,
        model: asset.model,
        prompt: asset.prompt,
        version: asset.version,
        metadata: asset.metadata,
        type: asset.type,
        subType: asset.subType,
        createdAt: asset.createdAt,
        branch: asset.branch?.name || "main",
      };

      if (asset.type === "image") {
        if (asset.subType === "segment-edit") {
          tree.imageGeneration.segmentEdits.push(assetItem);
        } else if (asset.subType === "version") {
          tree.imageGeneration.imageVersions.push(assetItem);
        } else {
          tree.imageGeneration.generatedImages.push(assetItem);
        }
      } else if (asset.type === "video") {
        tree.videoGeneration.generatedVideos.push(assetItem);
      } else if (asset.type === "music") {
        tree.musicGeneration.generatedMusic.push(assetItem);
      } else if (asset.type === "text-to-audio") {
        tree.textToAudio.generatedAudio.push(assetItem);
      } else if (asset.type === "detect-error") {
        if (asset.subType === "report") {
          tree.detectError.inspectionReports.push(assetItem);
        } else if (asset.metadata?.mediaType === "video") {
          tree.detectError.uploadedVideos.push(assetItem);
        } else {
          tree.detectError.uploadedImages.push(assetItem);
        }
      }
    });

    return res.status(200).json({
      success: true,
      projectId,
      tree,
      totalAssets: assets.length + commits.filter((c) => c.generatedImage).length,
    });
  } catch (error) {
    console.error("Failed to load project assets:", error);
    return res.status(500).json({ message: error.message || "Failed to load project assets" });
  }
};

export const updateAsset = async (req, res) => {
  try {
    const { id } = req.params;
    const { title } = req.body;

    const asset = await ProjectAsset.findById(id);

    if (asset) {
      const { error } = await checkProjectAccess(asset.project, req.user.id);
      if (error) return res.status(403).json({ message: error });
      asset.title = title;
      await asset.save();
      return res.status(200).json({ success: true, asset });
    }

    const commit = await Commit.findById(id);
    if (!commit) return res.status(404).json({ message: "Asset not found" });
    const { error } = await checkProjectAccess(commit.project, req.user.id);
    if (error) return res.status(403).json({ message: error });
    commit.message = title;
    await commit.save();
    return res.status(200).json({ success: true, asset: commit });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const deleteAsset = async (req, res) => {
  try {
    const { id } = req.params;
    const asset = await ProjectAsset.findById(id);
    if (asset) {
      const { error } = await checkProjectAccess(asset.project, req.user.id);
      if (error) return res.status(403).json({ message: error });
      await asset.deleteOne();
    } else {
      const commit = await Commit.findById(id);
      if (commit) {
        const { error } = await checkProjectAccess(commit.project, req.user.id);
        if (error) return res.status(403).json({ message: error });
        commit.generatedImage = "";
        await commit.save();
      }
    }
    return res.status(200).json({ success: true, message: "Asset deleted" });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
