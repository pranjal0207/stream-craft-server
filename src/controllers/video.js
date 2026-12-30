import { v4 as uuidv4 } from "uuid";
import ConsumerUser from "../models/ConsumerUser.js";
import UploaderUser from "../models/UploaderUser.js";
import Video from "../models/Video.js";
import Comment from "../models/Comment.js";
import { deleteFolderFromS3 } from "../services/s3/delete.js";
import { getSignedUrl } from "../services/s3/get.js";
import Tag from "../models/Tag.js";
import ModeratorUser from "../models/ModeratorUser.js";
import { discardUpload } from "../services/s3/upload.js";
import { canView } from "../services/canView.js";

// Also the most a consumer's history holds; a video that has dropped off it counts as a new view.
const HISTORY_LIMIT = 200;

export const getVideoByID = async (req, res) => {
  // If token is present a video url will also be generated.
  try {
    const videoId = req.params.videoId;
    const userId = req.body.id;

    const video = await Video.findOne({ video_id: videoId });
    if (!video || !canView(req.auth, video)) {
      return res.status(404).json({ message: "Video not found" });
    }
    let videoUrl = null;
    if (userId) {
      const videoPath = `${video.uploaderId}/${videoId}/video`;
      videoUrl = await getSignedUrl(videoPath);

      // A consumer's first view goes on their history and counts once. TODO: uploader history.
      if (req.body.type == "consumer") {
        const { modifiedCount } = await ConsumerUser.updateOne(
          { user_id: userId, viewHistory: { $ne: videoId } },
          { $push: { viewHistory: { $each: [videoId], $slice: -HISTORY_LIMIT } } }
        );
        if (modifiedCount) {
          await Video.updateOne({ video_id: videoId }, { $inc: { views: 1 } });
          video.views += 1;
        }
      }
    }
    res.status(200).json({ message: video, videoUrl: videoUrl });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const getThumbnailById = async (req, res) => {
  try {
    const videoId = req.params.videoId;
    const userId = req.body.id;

    const video = await Video.findOne({ video_id: videoId });
    if (!video || !canView(req.auth, video)) {
      return res.status(404).json({ message: "Video not found" });
    }
    const videoPath = `${video.uploaderId}/${videoId}/thumbnail`;
    const thumbnailUrl = await getSignedUrl(videoPath);
    res.status(200).json({ message: video, thumbnailUrl: thumbnailUrl });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

// Runs before multer, so a caller who cannot upload never gets a byte into the bucket.
export const requireUploader = async (req, res, next) => {
  try {
    const user = await UploaderUser.findOne({ user_id: req.auth.id });
    if (!user) return res.status(403).json({ message: "Only uploaders can upload" });
    next();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const createNewVideo = async (req, res) => {
  const userId = req.body.id;
  const videoId = req.body.videoId;
  let rowSaved = false;
  // The files are already stored, so every way out without a record has to remove them.
  const abandon = async (status, body) => {
    if (rowSaved) await Video.deleteOne({ video_id: videoId }).catch(console.error);
    await discardUpload(userId, videoId);
    res.status(status).json(body);
  };
  try {
    const user = await UploaderUser.findOne({ user_id: userId });
    if (!user) return await abandon(404, { message: "UploaderUser not found" });

    // Optional Parameter
    const tagName = req.body.tagName;
    let tagId = null;
    if (tagName) {
      const tag = await Tag.findOne({ tagName: String(tagName).toLowerCase() });
      if (!tag) return await abandon(400, { message: `Tag ${tagName} not found` });
      tagId = tag.tagId;
    }
    const newVideo = new Video({
      video_id: videoId,
      title: req.body.title,
      description: req.body.description,
      uploadDate: new Date(),
      uploaderId: userId,
      tagId: tagId,
    });
    const saveVideo = await newVideo.save();
    rowSaved = true;
    user.uploadedVideos.push(videoId);
    await user.save();
    res.status(200).json({ message: saveVideo });
  } catch (error) {
    console.error(error);
    await abandon(500, { error: error.message });
  }
};

export const updateTitleDescription = async (req, res) => {
  try {
    const videoId = req.params.videoId;
    let title = req.body.title;
    let description = req.body.description;
    const userId = req.body.id;
    const user = await UploaderUser.findOne({ user_id: userId });
    if (!user) {
      return res.status(404).json({ message: "UploaderUser not found" });
    }
    if (!user.uploadedVideos.includes(videoId))
      return res.status(403).json({
        message: "Video not has not been uploaded by user - UNAUTHORIZED",
      });
    const updatedVideo = await Video.findOneAndUpdate(
      { video_id: videoId },
      { title: title, description: description },
      { new: true }
    );
    res.status(200).json({ message: updatedVideo });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const deleteVideo = async (req, res) => {
  try {
    const videoId = req.params.videoId;
    const userId = req.body.id;
    const user = await UploaderUser.findOne({ user_id: userId });
    if (!user) {
      return res.status(404).json({ message: "UploaderUser not found" });
    }
    if (!user.uploadedVideos.includes(videoId))
      return res.status(403).json({
        message: "Video not has not been uploaded by user - UNAUTHORIZED",
      });

    user.uploadedVideos = user.uploadedVideos.filter(
      (uploaderVideoId) => uploaderVideoId !== videoId
    );

    await user.save();

    const mongoStatus = await Video.deleteOne({ video_id: videoId });

    const videoFolder = `${req.body.id}/${videoId}`;
    const s3Status = await deleteFolderFromS3(videoFolder);

    res.status(200).json({ s3Status: s3Status, mongoStatus: mongoStatus });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const getTopVideos = async (req, res) => {
  try {
    const n = parseInt(req.query.n);
    const tagName = req.query.tagName;

    if (isNaN(n) || n <= 0) {
      return res
        .status(400)
        .json({ message: "Please provide a valid positive integer for 'n'" });
    }

    let query = { moderated: false };

    if (tagName) {
      const tag = await Tag.findOne({ tagName: tagName.toLowerCase() });
      if (!tag) {
        return res.status(404).json({ message: `Tag ${tagName} not found` });
      }
      query.tagId = tag.tagId;
    }

    const topNVideos = await Video.find(query)
      .sort({ uploadDate: -1 })
      .limit(n);

    // if (!topNVideos || topNVideos.length === 0) {
    //   return res.status(404).json({ message: "No top videos found" });
    // }

    res.status(200).json({ top_videos: topNVideos });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const getVideoWithQuery = async (req, res) => {
  try {
    const searchQuery = req.query.search;

    if (!searchQuery) {
      return res.status(400).json({ message: "Please provide a search query" });
    }

    const videos = await Video.find({
      title: { $regex: searchQuery, $options: "i" },
      moderated: { $ne: true },
    });

    // if (!videos || videos.length === 0) {
    //   return res
    //     .status(404)
    //     .json({ message: `No videos found with '${searchQuery}' in title` });
    // }

    res.status(200).json({ videos: videos });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const likeVideo = async (req, res) => {
  try {
    const videoId = req.params.videoId;
    const userId = req.body.id;

    const video = await Video.findOne({ video_id: videoId });
    if (!video || !canView(req.auth, video)) {
      return res.status(404).json({ message: "Video not found" });
    }

    const user = await ConsumerUser.findOne({ user_id: userId });

    if (!user) {
      return res.status(404).json({ message: "ConsumerUser not found" });
    }

    if (user.likedVideos.includes(videoId)) {
      return res
        .status(208)
        .json({ message: "Video already liked", video: video });
    }

    const dislikedIndex = user.dislikedVideos.indexOf(videoId);
    if (dislikedIndex !== -1) {
      user.dislikedVideos.splice(dislikedIndex, 1);
      video.dislikes -= 1;
    }

    video.likes += 1;

    user.likedVideos.push(videoId);

    await video.save();
    await user.save();

    res.status(200).json({ message: "Video liked successfully", video: video });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const dislikeVideo = async (req, res) => {
  try {
    const videoId = req.params.videoId;
    const userId = req.body.id;
    const video = await Video.findOne({ video_id: videoId });
    if (!video || !canView(req.auth, video)) {
      return res.status(404).json({ message: "Video not found" });
    }

    const user = await ConsumerUser.findOne({ user_id: userId });
    if (!user) {
      return res.status(404).json({ message: "ConsumerUser not found" });
    }

    if (user.dislikedVideos.includes(videoId)) {
      return res
        .status(208)
        .json({ message: "Video already disliked", video: video });
    }

    const likedIndex = user.likedVideos.indexOf(videoId);
    if (likedIndex !== -1) {
      user.likedVideos.splice(likedIndex, 1);
      video.likes -= 1;
    }
    video.dislikes += 1;

    user.dislikedVideos.push(videoId);

    await video.save();
    await user.save();

    res
      .status(200)
      .json({ message: "Video disliked successfully", video: video });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const addComment = async (req, res) => {
  try {
    const text = req.body.text;
    const videoId = req.params.videoId;
    const userId = req.body.id;
    const commentId = uuidv4();

    const video = await Video.findOne({ video_id: videoId });
    if (!video || !canView(req.auth, video)) {
      return res.status(404).json({ message: "Video not found" });
    }
    video.comments.push(commentId);
    await video.save();

    const newComment = new Comment({
      commentId: commentId,
      text: text,
      userId: userId,
      videoId: videoId,
      postDate: new Date(),
    });
    await newComment.save();
    res
      .status(200)
      .json({ message: "Comment added successfully", comment: newComment });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const getComments = async (req, res) => {
  try {
    const videoId = req.params.videoId;

    const video = await Video.findOne({ video_id: videoId });
    if (!video || !canView(req.auth, video)) {
      return res.status(404).json({ message: "Video not found" });
    }

    const comments = await Comment.find({ videoId: videoId });

    res.status(200).json({ comments: comments });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};

export const moderateVideo = async (req, res) => {
  try {
    const videoId = req.params.videoId;
    const userId = req.body.id;
    const { moderated } = req.body;

    const user = await ModeratorUser.findOne({ user_id: userId });
    if (!user) {
      return res.status(404).json({ message: "ModeratorUser not found" });
    }
    // The caller says which state they want, so a repeated or stale click cannot flip it back.
    if (typeof moderated !== "boolean") {
      return res.status(400).json({ message: "'moderated' must be true or false" });
    }

    const video = await Video.findOneAndUpdate(
      { video_id: videoId },
      { moderated },
      { new: true }
    );
    if (!video) {
      return res.status(404).json({ message: "Video not found" });
    }
    await ModeratorUser.updateOne({ user_id: userId }, { $addToSet: { moderatedVideos: videoId } });

    res.status(200).json({
      message: video,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
};
