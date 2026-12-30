// The one rule for who may see a video. A taken-down video is visible to moderators and its uploader.
export const canView = (auth, video) =>
  !video.moderated ||
  auth?.type === "moderator" ||
  (!!auth?.id && video.uploaderId === auth.id);
