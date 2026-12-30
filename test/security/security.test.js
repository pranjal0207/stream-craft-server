// Run from the repo root (needs the repo's normal dependencies, no devDependencies):
//   node --test test/security/
// Real routes, middleware, controllers and multer-s3 run in a real Express app. Mongoose
// models are stubbed by replacing their methods; the S3 client is an in-memory fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import AWS from "aws-sdk";

process.env.JWT_SECRET = "test-secret-not-real";
process.env.AWS_ACCESS_KEY_ID = "fake";
process.env.AWS_SECRET_ACCESS_KEY = "fake";
process.env.AWS_REGION = "us-east-1";
process.env.MAX_UPLOAD_BYTES = "1024";

// In-memory S3: the real multer-s3 engine and delete helper run against it.
const bucket = new Set();
AWS.S3.prototype.upload = ({ Key, Body }) => ({
  on() {},
  send(cb) {
    Body.on("data", () => {});
    Body.on("end", () => (bucket.add(Key), cb(null, {})));
  },
});
const s3Api = Object.getPrototypeOf(new AWS.S3());
s3Api.deleteObject = ({ Key }, cb) => {
  bucket.delete(Key);
  return cb ? cb(null, {}) : { promise: async () => ({}) };
};
s3Api.listObjectsV2 = ({ Prefix }, cb) =>
  cb(null, { Contents: [...bucket].filter((k) => k.startsWith(Prefix)).map((Key) => ({ Key })) });

const { default: user } = await import("../../src/routes/user.js");
const { default: video } = await import("../../src/routes/video.js");
const { default: login } = await import("../../src/routes/login.js");
const { default: ConsumerUser } = await import("../../src/models/ConsumerUser.js");
const { default: UploaderUser } = await import("../../src/models/UploaderUser.js");
const { default: ModeratorUser } = await import("../../src/models/ModeratorUser.js");
const { default: Video } = await import("../../src/models/Video.js");
const { default: Comment } = await import("../../src/models/Comment.js");
const { default: Tag } = await import("../../src/models/Tag.js");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/api/user", user);
app.use("/api/video", video);
app.use("/api/login", login);

const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
const port = server.address().port;

const token = (id, type) => jwt.sign({ id, type }, process.env.JWT_SECRET);

// node:http, because fetch refuses a body on GET and the finding needs one.
const call = (method, path, { body, auth, headers = {} } = {}) =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const h = { ...headers };
    if (auth) h.Authorization = `Bearer ${auth}`;
    if (data !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
    if (data !== undefined) h["Content-Length"] = Buffer.byteLength(data);
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: h }, (res) => {
      let t = "";
      res.on("data", (c) => (t += c));
      res.on("end", () => resolve({ status: res.statusCode, json: t ? (() => { try { return JSON.parse(t); } catch { return t; } })() : null }));
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });

const consumerDoc = () =>
  new ConsumerUser({ user_id: "victim", email: "v@x.io", firstName: "V", lastName: "V", password: "HASH-VALUE" });

const hidden = () => ({ video_id: "v1", uploaderId: "u1", moderated: true });

test("1a. anonymous caller cannot pose as moderator via body.type", async () => {
  Video.findOne = async () => hidden();
  const r = await call("GET", "/api/video/getThumbnail/v1", { body: { type: "moderator" } });
  assert.equal(r.status, 404);
});

test("1b. valid consumer token cannot be upgraded by body.type", async () => {
  Video.findOne = async () => hidden();
  const r = await call("GET", "/api/video/getThumbnail/v1", { auth: token("c1", "consumer"), body: { type: "moderator", id: "u1" } });
  assert.equal(r.status, 404);
});

test("1c. multipart upload: client-sent id and videoId never reach the controller", async () => {
  let lookedUp, saved;
  UploaderUser.findOne = async ({ user_id }) => ((lookedUp = user_id), { uploadedVideos: [], save: async () => {} });
  Video.prototype.save = async function () { return (saved = this); };
  const form = uploadForm({ id: "victim-uploader", videoId: "attacker-chosen-id", title: "t" });
  const res = await fetch(`http://127.0.0.1:${port}/api/video/newVideo`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token("attacker", "uploader")}` },
    body: form,
  });
  assert.equal(res.status, 200);
  assert.equal(lookedUp, "attacker");
  assert.equal(saved.uploaderId, "attacker");
  assert.notEqual(saved.video_id, "attacker-chosen-id");
});

test("2a. PUT other user's account is refused with 403 and nothing is written", async () => {
  let wrote = false;
  ConsumerUser.findOneAndUpdate = async () => ((wrote = true), consumerDoc());
  const r = await call("PUT", "/api/user/consumer/victim", { auth: token("attacker", "consumer"), body: { email: "pwn@x.io", password: "" } });
  assert.equal(r.status, 403);
  assert.equal(wrote, false);
});

test("2b. GET user: anonymous refused; non-owner gets public fields only; owner gets no hash", async () => {
  const full = () => {
    const d = new UploaderUser({ user_id: "victim", email: "v@x.io", firstName: "V", lastName: "W", password: "HASH-VALUE", description: "about", subscribers: ["s1"], viewHistory: ["h1"] });
    return d;
  };
  UploaderUser.findOne = async () => full();
  const anon = await call("GET", "/api/user/uploader/victim");
  assert.ok(anon.status === 401 || anon.status === 403, `anonymous got ${anon.status}`);

  const other = await call("GET", "/api/user/uploader/victim", { auth: token("viewer", "consumer") });
  assert.equal(other.status, 200);
  assert.deepEqual(Object.keys(other.json.user).sort(), ["description", "firstName", "lastName", "type", "user_id"]);
  assert.equal(other.json.user.firstName, "V");
  assert.ok(!JSON.stringify(other.json).includes("HASH-VALUE"));
  assert.ok(!JSON.stringify(other.json).includes("v@x.io"));

  const own = await call("GET", "/api/user/uploader/victim", { auth: token("victim", "uploader") });
  assert.equal(own.status, 200);
  assert.equal(own.json.user.email, "v@x.io");
  assert.deepEqual(own.json.user.subscribers, ["s1"]);
  assert.equal("password" in own.json.user, false);
  assert.ok(!JSON.stringify(own.json).includes("HASH-VALUE"));
});

test("2b'. consumer profile for a non-owner has no description key and no lists", async () => {
  ConsumerUser.findOne = async () => consumerDoc();
  const other = await call("GET", "/api/user/consumer/victim", { auth: token("viewer", "consumer") });
  assert.deepEqual(Object.keys(other.json.user).sort(), ["firstName", "lastName", "type", "user_id"]);
});

test("2d. owner PUT response has no password hash", async () => {
  ConsumerUser.findOne = async () => Object.assign(consumerDoc(), { password: await bcrypt.hash("oldpw", 4) });
  ConsumerUser.findOneAndUpdate = async () => consumerDoc();
  const r = await call("PUT", "/api/user/consumer/victim", { auth: token("victim", "consumer"), body: { email: "n@x.io", password: "newpw123", currentPassword: "oldpw" } });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.email, "v@x.io");
  assert.equal("password" in r.json.user, false);
  assert.ok(!JSON.stringify(r.json).includes("HASH-VALUE"));
});

test("2c. getWatchedVideos has the owner check", async () => {
  ConsumerUser.findOne = async () => ({ viewHistory: ["a"] });
  Video.find = () => ({ limit: async () => [] });
  const other = await call("GET", "/api/user/getWatchedVideos/victim?n=1", { auth: token("attacker", "consumer") });
  assert.equal(other.status, 403);
  const own = await call("GET", "/api/user/getWatchedVideos/victim?n=1", { auth: token("victim", "consumer") });
  assert.equal(own.status, 200);
});

test("3b. public sign-up cannot create a moderator", async () => {
  let saved = false;
  ModeratorUser.prototype.save = async function () { saved = true; return this; };
  const r = await call("POST", "/api/login/moderator/register", {
    body: { email: "m@x.io", password: "pw12345", firstName: "M", lastName: "N" },
  });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.equal(r.json.token, undefined);
  assert.equal(saved, false);
});

for (const type of ["consumer", "uploader"]) {
  test(`3. registration works for ${type}`, async () => {
    const Cls = { consumer: ConsumerUser, uploader: UploaderUser }[type];
    let saved;
    Cls.prototype.save = async function () { return (saved = this); };
    const r = await call("POST", `/api/login/${type}/register`, {
      body: { email: "A@x.io", password: "pw12345", firstName: "A", lastName: "B", description: "about me" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.token);
    assert.equal("password" in r.json.user, false);
    if (type === "uploader") assert.equal(saved.description, "about me");
  });
}

test("4. 500 responses carry error.message (not {}) and the error is logged", async () => {
  ConsumerUser.findOne = async () => { throw new Error("db exploded"); };
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a);
  try {
    const r = await call("POST", "/api/login/consumer", { body: { email: "a@x.io", password: "x" } });
    assert.equal(r.status, 500);
    assert.equal(r.json.message, "db exploded");
  } finally {
    console.error = orig;
  }
  assert.ok(logged.length >= 1, "error must be logged with console.error");
});

// ---- upload ----
const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");

function uploadForm(fields = {}, files = [["video/mp4", mp4], ["image/png", png]]) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (k !== "tagName") form.append(k, v);
  for (const [type, bytes] of files) form.append("files", new Blob([bytes], { type }), "f.bin");
  if (fields.tagName) form.append("tagName", fields.tagName); // the web client sends it after the files
  return form;
}

const upload = async (form, type = "uploader") => {
  const res = await fetch(`http://127.0.0.1:${port}/api/video/newVideo`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token("up1", type)}` },
    body: form,
  });
  return { status: res.status, json: await res.json() };
};

const stubUploadDb = () => {
  const db = { rows: [], refs: [] };
  bucket.clear();
  UploaderUser.findOne = async () => ({ uploadedVideos: db.refs, save: async () => {} });
  Video.prototype.save = async function () { db.rows.push(this); return this; };
  Video.deleteOne = async ({ video_id }) => (db.rows = db.rows.filter((r) => r.video_id !== video_id));
  Tag.findOne = async ({ tagName }) => (tagName === "sports" ? { tagId: 1 } : null);
  return db;
};

const assertNothingLeft = (db) => {
  assert.equal(bucket.size, 0, `left in bucket: ${[...bucket]}`);
  assert.equal(db.rows.length, 0);
  assert.equal(db.refs.length, 0);
};

test("5a. a good upload stores both objects, the row and the reference", async () => {
  const db = stubUploadDb();
  const r = await upload(uploadForm({ title: "t", description: "d", tagName: "Sports" }));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(bucket.size, 2);
  assert.equal(db.rows.length, 1);
  assert.equal(db.refs.length, 1);
});

test("5b. a consumer token is refused before anything reaches S3", async () => {
  const db = stubUploadDb();
  UploaderUser.findOne = async () => null;
  const r = await upload(uploadForm({ title: "t" }), "consumer");
  assert.equal(r.status, 403);
  assertNothingLeft(db);
});

for (const [name, files, status] of [
  ["unsupported type", [["video/mp4", mp4], ["text/html", png]], 415],
  ["dot-prefixed type", [["x.video/mp4", mp4], ["image/png", png]], 415],
  ["file over the size limit", [["image/png", png], ["video/mp4", Buffer.alloc(4096, 1)]], 413],
  ["no thumbnail", [["video/mp4", mp4]], 400],
  ["two videos", [["video/mp4", mp4], ["video/mp4", mp4]], 400],
]) {
  test(`5c. ${name}: ${status}, and nothing is left behind`, async () => {
    const db = stubUploadDb();
    const r = await upload(uploadForm({ title: "t", description: "d" }, files));
    assert.equal(r.status, status, JSON.stringify(r.json));
    assertNothingLeft(db);
  });
}

test("5d. unknown tag: 400, and nothing is left behind", async () => {
  const db = stubUploadDb();
  const r = await upload(uploadForm({ title: "t", description: "d", tagName: "nope" }));
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assertNothingLeft(db);
});

test("5e. a failed reference write removes the row and the objects", async () => {
  const db = stubUploadDb();
  UploaderUser.findOne = async () => ({ uploadedVideos: [], save: async () => { throw new Error("db down"); } });
  const r = await upload(uploadForm({ title: "t", description: "d" }));
  assert.equal(r.status, 500);
  assertNothingLeft(db);
});

// ---- visibility after a takedown ----
for (const [method, path, body] of [
  ["PUT", "/api/video/v1/like"],
  ["PUT", "/api/video/v1/dislike"],
  ["POST", "/api/video/v1/comment", { text: "hi" }],
  ["GET", "/api/video/v1/comment"],
]) {
  test(`6. ${method} ${path} on a hidden video is 404 for a consumer`, async () => {
    let wrote = false;
    const doc = () => ({ ...hidden(), comments: [], likes: 0, dislikes: 0, save: async () => { wrote = true; } });
    Video.findOne = async () => doc();
    ConsumerUser.findOne = async () => ({ likedVideos: [], dislikedVideos: [], save: async () => { wrote = true; } });
    Comment.find = async () => [{ text: "secret" }];
    Comment.prototype.save = async () => { wrote = true; };
    const r = await call(method, path, { auth: token("c1", "consumer"), body });
    assert.equal(r.status, 404, JSON.stringify(r.json));
    assert.equal(wrote, false);
  });
}

test("6b. owner and moderator still see a hidden video's comments", async () => {
  Video.findOne = async () => hidden();
  Comment.find = async () => [];
  for (const auth of [token("u1", "uploader"), token("m1", "moderator")])
    assert.equal((await call("GET", "/api/video/v1/comment", { auth })).status, 200);
});

test("6c. watch history leaves out hidden videos", async () => {
  let query;
  ConsumerUser.findOne = async () => ({ viewHistory: ["a"] });
  Video.find = (q) => ((query = q), { limit: async () => [] });
  await call("GET", "/api/user/getWatchedVideos/c1?n=5", { auth: token("c1", "consumer") });
  assert.deepEqual(query.moderated, { $ne: true });
});

// ---- moderation ----
test("7a. moderation sets an explicit state; repeating it changes nothing", async () => {
  const video = { video_id: "v1", moderated: false };
  const list = new Set();
  ModeratorUser.findOne = async () => ({ user_id: "m1", moderatedVideos: [], save: async () => {} });
  ModeratorUser.updateOne = async (_q, u) => (list.add(u.$addToSet.moderatedVideos), { modifiedCount: 1 });
  Video.findOneAndUpdate = async (_q, u) => Object.assign(video, u);
  const auth = token("m1", "moderator");
  for (const moderated of [true, true]) {
    const r = await call("PUT", "/api/video/v1/moderate", { auth, body: { moderated } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(video.moderated, true);
  }
  assert.equal(list.size, 1);
  assert.equal((await call("PUT", "/api/video/v1/moderate", { auth, body: {} })).status, 400);
  assert.equal(video.moderated, true);
});

test("7b. a non-moderator cannot change the state", async () => {
  let wrote = false;
  ModeratorUser.findOne = async () => null;
  Video.findOneAndUpdate = async () => (wrote = true);
  const r = await call("PUT", "/api/video/v1/moderate", { auth: token("c1", "consumer"), body: { moderated: false } });
  assert.equal(r.status, 404);
  assert.equal(wrote, false);
});

// ---- accounts ----
test("8a. getModeratedVideos is owner-only", async () => {
  ModeratorUser.findOne = async () => ({ moderatedVideos: ["v1"] });
  Video.find = () => ({ limit: async () => [] });
  const other = await call("GET", "/api/user/getModeratedVideos/m1", { auth: token("c1", "consumer") });
  assert.equal(other.status, 403);
  const own = await call("GET", "/api/user/getModeratedVideos/m1", { auth: token("m1", "moderator") });
  assert.equal(own.status, 200);
});

test("8b. changing email or password needs the current password", async () => {
  let update;
  const stored = await bcrypt.hash("oldpw", 4);
  ConsumerUser.findOne = async () => Object.assign(consumerDoc(), { password: stored });
  ConsumerUser.findOneAndUpdate = async (_q, u) => ((update = u), consumerDoc());
  const put = (body) => call("PUT", "/api/user/consumer/victim", { auth: token("victim", "consumer"), body });
  for (const currentPassword of [undefined, "", "wrong", 5]) {
    const r = await put({ email: "New@x.io", password: "", currentPassword });
    assert.equal(r.status, 403, `${currentPassword}`);
  }
  assert.equal(update, undefined);
  assert.equal((await put({ email: "New@x.io", password: "", currentPassword: "oldpw" })).status, 200);
  assert.deepEqual(update, { email: "new@x.io" });
});

test("8c. login matches the email as typed, then lowercased", async () => {
  const stored = await bcrypt.hash("pw", 4);
  for (const saved of ["a@x.io", "Legacy@x.io"]) {
    ConsumerUser.findOne = async ({ email }) => (email === saved ? Object.assign(consumerDoc(), { password: stored }) : null);
    const typed = saved === "a@x.io" ? "A@X.io" : saved;
    const r = await call("POST", "/api/login/consumer", { body: { email: typed, password: "pw" } });
    assert.equal(r.status, 200, `${typed}: ${JSON.stringify(r.json)}`);
  }
  const bad = await call("POST", "/api/login/consumer", { body: { email: { $ne: null }, password: "pw" } });
  assert.equal(bad.status, 400);
});

// ---- history and views ----
test("9. a consumer's first view is recorded once and counted once; history is capped", async () => {
  const history = [];
  let views = 0, cap;
  Video.findOne = async () => ({ video_id: "v1", uploaderId: "u1", moderated: false, views });
  ConsumerUser.updateOne = async (q, u) => {
    cap = u.$push.viewHistory.$slice;
    if (history.includes(q.viewHistory.$ne)) return { modifiedCount: 0 };
    history.push(...u.$push.viewHistory.$each);
    return { modifiedCount: 1 };
  };
  Video.updateOne = async (_q, u) => (views += u.$inc.views);
  const auth = token("c1", "consumer");
  const first = await call("GET", "/api/video/getVideo/v1", { auth });
  const second = await call("GET", "/api/video/getVideo/v1", { auth });
  assert.equal(first.json.message.views, 1, JSON.stringify(first.json));
  assert.equal(second.json.message.views, 1);
  assert.deepEqual(history, ["v1"]);
  assert.equal(cap, -200);
});

test("cleanup", () => { server.closeAllConnections(); server.close(); });
