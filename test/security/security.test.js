// Run from the repo root (needs the repo's normal dependencies, no devDependencies):
//   node --test test/security/
// Real routes, middleware and controllers run in a real Express app. Mongoose models are
// stubbed by replacing their static methods; S3 is never called (upload test sends no file).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import jwt from "jsonwebtoken";

process.env.JWT_SECRET = "test-secret-not-real";
process.env.AWS_ACCESS_KEY_ID = "fake";
process.env.AWS_SECRET_ACCESS_KEY = "fake";
process.env.AWS_REGION = "us-east-1";

const { default: user } = await import("../../src/routes/user.js");
const { default: video } = await import("../../src/routes/video.js");
const { default: login } = await import("../../src/routes/login.js");
const { default: ConsumerUser } = await import("../../src/models/ConsumerUser.js");
const { default: UploaderUser } = await import("../../src/models/UploaderUser.js");
const { default: ModeratorUser } = await import("../../src/models/ModeratorUser.js");
const { default: Video } = await import("../../src/models/Video.js");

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

test("1a. anonymous caller cannot pose as moderator via body.type", async () => {
  let params;
  Video.findOne = async (p) => ((params = p), p.moderated === false ? null : { video_id: "v1", uploaderId: "u1", moderated: true });
  const r = await call("GET", "/api/video/getThumbnail/v1", { body: { type: "moderator" } });
  assert.equal(params.moderated, false, "moderated filter must apply to an anonymous caller");
  assert.equal(r.status, 404);
});

test("1b. valid consumer token cannot be upgraded by body.type", async () => {
  let params;
  UploaderUser.findOne = async () => null;
  Video.findOne = async (p) => ((params = p), null);
  await call("GET", "/api/video/getThumbnail/v1", { auth: token("c1", "consumer"), body: { type: "moderator", id: "other" } });
  assert.equal(params.moderated, false);
});

test("1c. multipart upload: client-sent id and videoId never reach the controller", async () => {
  let lookedUp, saved;
  UploaderUser.findOne = async ({ user_id }) => ((lookedUp = user_id), { uploadedVideos: [], save: async () => {} });
  Video.prototype.save = async function () { return (saved = this); };
  const form = new FormData(); // no file part, so multer-s3 / S3 is not exercised
  form.append("id", "victim-uploader");
  form.append("videoId", "attacker-chosen-id");
  form.append("title", "t");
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
  ConsumerUser.findOneAndUpdate = async () => consumerDoc();
  const r = await call("PUT", "/api/user/consumer/victim", { auth: token("victim", "consumer"), body: { email: "n@x.io", password: "newpw123" } });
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

test("cleanup", () => { server.closeAllConnections(); server.close(); });
