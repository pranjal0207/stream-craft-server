import test from "node:test";
import assert from "node:assert/strict";
import { createVideoDeletion } from "../src/services/videoDeletion.js";
import { makeWorld } from "./fakes.js";

const req = { uploaderId: "u1", videoId: "v1" };
const build = (w) => createVideoDeletion({ store: w.store, objects: w.objects_, intents: w.intents_ });

// Old order from src/controllers/video.js: user.save() L157 (drop ref), Video.deleteOne L159,
// deleteFolderFromS3 L162. No intent record, so nothing can resume it.
const oldDelete = async (w) => {
  await w.store.removeRef("u1", "v1");
  await w.store.deleteRow("v1");
  await w.objects_.deleteFolder("u1/v1");
};
const points = (opsPerRun) => [...Array(opsPerRun * 2).keys()];

test("characterisation: old deleteVideo, orphans per crash point", async () => {
  const rows = [];
  for (const p of points(3)) {
    const w = makeWorld(); w.crashAt = p;
    await oldDelete(w).catch(() => {});
    rows.push({ crash: `${p % 2 ? "after" : "before"} step ${p >> 1} (${["removeRef L157", "deleteRow L159", "S3 L162"][p >> 1]})`, state: w.orphans() });
  }
  console.table(rows);
  assert.ok(rows.some((r) => r.state !== "none"), "old code leaves orphans");
  assert.equal(rows.filter((r) => r.state !== "none").length, 4); // 4 of 6 crash points, unrecoverable
});

test("new design: every crash point is repaired by resume(), and resume() twice is a no-op", async () => {
  // run is begin + 3 steps + finish (+ hasRef read) = 6 ops
  const rows = [];
  for (const p of points(6)) {
    const w = makeWorld(); w.crashAt = p;
    const d = build(w);
    await d.requestDelete(req).catch(() => {});
    w.crashAt = null;
    const before = w.orphans();
    await d.resume();
    const once = w.state();
    await d.resume();
    assert.equal(w.state(), once, `resume not idempotent at ${p}`);
    // A crash before begin means the request never took effect: still fully present.
    const gone = w.rows.size === 0 && w.refs.size === 0 && w.objects.size === 0 && w.intents.size === 0;
    const intact = w.rows.size === 1 && w.refs.size === 1 && w.objects.size === 2 && w.intents.size === 0;
    assert.ok(gone || intact, `orphans at ${p}: ${w.orphans()}`);
    rows.push({ crash: `${p % 2 ? "after" : "before"} op ${p >> 1}`, beforeResume: before, afterResume: gone ? "deleted" : "untouched" });
  }
  console.table(rows);
});

test("concurrent double delete: one deletes, the other backs off, no error", async () => {
  const w = makeWorld(); const d = build(w);
  const r = await Promise.all([d.requestDelete(req), d.requestDelete(req)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ["already-deleting", "deleted"]);
  assert.equal(w.orphans(), "none");
  assert.equal(w.rows.size + w.refs.size + w.objects.size + w.intents.size, 0);
});

test("a non-owner is refused and nothing is written", async () => {
  const w = makeWorld(); const d = build(w);
  assert.equal((await d.requestDelete({ uploaderId: "u2", videoId: "v1" })).status, "forbidden");
  assert.equal(w.intents.size, 0);
});
