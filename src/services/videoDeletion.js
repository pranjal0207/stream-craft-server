// Delete as an outbox: record the intent first, then run idempotent steps.
// Ports only (no mongoose / aws-sdk imports), so a crash at any step can be replayed.
//   store:   hasRef(uploaderId, videoId), removeRef(uploaderId, videoId), deleteRow(videoId)
//   objects: deleteFolder(prefix)                      -- must succeed when nothing is there
//   intents: begin({videoId, uploaderId}) -> bool      -- atomic, unique on videoId (false if present)
//            pending() -> intents, finish(videoId)
export const createVideoDeletion = ({ store, objects, intents }) => {
  // Every step is safe to repeat; the intent is removed last, so it outlives any crash.
  const drain = async ({ videoId, uploaderId }) => {
    await store.removeRef(uploaderId, videoId);
    await store.deleteRow(videoId);
    await objects.deleteFolder(`${uploaderId}/${videoId}`);
    await intents.finish(videoId);
  };

  return {
    async requestDelete({ uploaderId, videoId }) {
      if (!(await store.hasRef(uploaderId, videoId))) return { status: "forbidden" };
      // The only write before the decision is the intent itself.
      if (!(await intents.begin({ videoId, uploaderId }))) return { status: "already-deleting" };
      await drain({ videoId, uploaderId });
      return { status: "deleted" };
    },
    // Call at startup (and on a timer). shortcut: serial and no lease, so two resumers may repeat steps; safe because steps are idempotent.
    async resume() {
      for (const intent of await intents.pending()) await drain(intent);
    },
  };
};
