// End to end against a real MongoDB and an S3 emulator, running the real index.js. Skipped unless both are given:
//   docker run -d -p 27017:27017 mongo:7
//   docker run -d -p 4566:4566 -e SERVICES=s3 localstack/localstack:3.8
//   MONGO_URI=mongodb://127.0.0.1:27017/sc-test S3_ENDPOINT=http://127.0.0.1:4566 node --test test/integration/
// The database named in MONGO_URI is dropped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import mongoose from "mongoose";
import AWS from "aws-sdk";
import { AWS_BUCKET_NAME as Bucket } from "../../config/aws-s3-config.js";

const { MONGO_URI, S3_ENDPOINT } = process.env;
const skip = !(MONGO_URI && S3_ENDPOINT) && "set MONGO_URI and S3_ENDPOINT";
const port = 4555;
const api = `http://127.0.0.1:${port}/api`;
const creds = { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_REGION: "us-west-2" };

let server, s3;
let log = "";

// Teardown is registered on the test itself: Node 20.4 does not run a top-level after() while the server is alive.
const start = async (t) => {
  t.after(async () => {
    server?.kill();
    await mongoose.disconnect();
  });
  s3 = new AWS.S3({ endpoint: S3_ENDPOINT, s3ForcePathStyle: true, region: "us-west-2", accessKeyId: "test", secretAccessKey: "test" });
  await s3.createBucket({ Bucket }).promise().catch((e) => { if (e.code !== "BucketAlreadyOwnedByYou") throw e; });
  await mongoose.connect(MONGO_URI);
  await mongoose.connection.dropDatabase();
  server = spawn(process.execPath, ["--import", "./test/integration/s3-endpoint.js", "index.js"], {
    env: { ...process.env, ...creds, PORT: String(port), JWT_SECRET: "integration-only", MAX_UPLOAD_BYTES: String(1024 * 1024) },
  });
  server.stderr.on("data", (d) => (log += d));
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("Server started") && resolve());
    server.on("exit", () => reject(new Error(`server exited:\n${log}`)));
    setTimeout(() => reject(new Error(`server did not start:\n${log}`)), 15000).unref();
  });
};

const call = async (method, path, { token, json, form } = {}) => {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (json) headers["Content-Type"] = "application/json";
  const res = await fetch(api + path, { method, headers, body: form ?? (json && JSON.stringify(json)) });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const objects = async () => (await s3.listObjectsV2({ Bucket }).promise()).Contents.map((o) => o.Key).sort();

const mp4 = Buffer.concat([Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"), Buffer.alloc(2000, 7)]);
const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");

const form = (tagName, video = mp4) => {
  const f = new FormData();
  f.append("title", "Title");
  f.append("description", "Description");
  f.append("files", new Blob([video], { type: "video/mp4" }), "v.mp4");
  f.append("files", new Blob([png], { type: "image/png" }), "t.png");
  f.append("tagName", tagName);
  return f;
};

test("register, upload, watch, take down, change password, delete", { skip }, async (t) => {
  await start(t);
  const db = mongoose.connection.db;
  await db.collection("tags").insertOne({ tagId: 1, tagName: "sports" });

  const register = async (type, email) => {
    const r = await call("POST", `/login/${type}/register`, { json: { email, password: "first-pw", firstName: "Ab", lastName: "Cd", description: "about" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { token: r.body.token, id: r.body.user.user_id };
  };
  const uploader = await register("uploader", "Up@Example.test");
  const consumer = await register("consumer", "co@example.test");
  // Moderators are created in the database, as in production.
  const other = await register("consumer", "mod@example.test");
  const hash = (await db.collection("consumerusers").findOne({ user_id: other.id })).password;
  await db.collection("moderatorusers").insertOne({ user_id: "mod-1", email: "mod@example.test", firstName: "Mo", lastName: "Dee", password: hash, moderatedVideos: [], type: "moderator" });
  const login = (type, email, password) => call("POST", `/login/${type}`, { json: { email, password } });
  const moderator = (await login("moderator", "MOD@example.test", "first-pw")).body;

  // uploads that must leave nothing in the bucket or the database
  assert.equal((await call("POST", "/video/newVideo", { token: consumer.token, form: form("Sports") })).status, 403);
  assert.equal((await call("POST", "/video/newVideo", { token: uploader.token, form: form("Nope") })).status, 400);
  assert.equal((await call("POST", "/video/newVideo", { token: uploader.token, form: form("Sports", Buffer.alloc(2 * 1024 * 1024, 1)) })).status, 413);
  assert.deepEqual(await objects(), []);
  assert.equal(await db.collection("videos").countDocuments(), 0);

  const up = await call("POST", "/video/newVideo", { token: uploader.token, form: form("Sports") });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const id = up.body.message.video_id;
  assert.deepEqual(await objects(), [`${uploader.id}/${id}/thumbnail`, `${uploader.id}/${id}/video`]);

  const watch = () => call("GET", `/video/getVideo/${id}`, { token: consumer.token });
  const first = await watch();
  assert.deepEqual(Buffer.from(await (await fetch(first.body.videoUrl)).arrayBuffer()), mp4);
  await watch();
  assert.equal((await db.collection("videos").findOne({ video_id: id })).views, 1);
  assert.deepEqual((await db.collection("consumerusers").findOne({ user_id: consumer.id })).viewHistory, [id]);

  const moderate = (moderated) => call("PUT", `/video/${id}/moderate`, { token: moderator.token, json: { moderated } });
  assert.equal((await moderate(true)).status, 200);
  assert.equal((await moderate(true)).body.message.moderated, true);
  assert.deepEqual((await db.collection("moderatorusers").findOne({ user_id: "mod-1" })).moderatedVideos, [id]);
  assert.equal((await watch()).status, 404);
  assert.equal((await call("GET", `/video/getThumbnail/${id}`)).status, 404);
  assert.equal((await call("GET", `/video/${id}/comment`, { token: consumer.token })).status, 404);
  assert.equal((await call("PUT", `/video/${id}/like`, { token: consumer.token })).status, 404);
  assert.deepEqual((await call("GET", `/user/getWatchedVideos/${consumer.id}?n=10`, { token: consumer.token })).body.watchedVideos, []);
  assert.equal((await call("GET", `/video/getVideo/${id}`, { token: uploader.token })).status, 200);
  assert.equal((await call("GET", `/user/getModeratedVideos/mod-1`, { token: consumer.token })).status, 403);
  assert.equal((await call("GET", `/user/getModeratedVideos/mod-1?n=10`, { token: moderator.token })).body.moderatedVideos.length, 1);
  await moderate(false);
  assert.equal((await watch()).status, 200);

  const change = (currentPassword) => call("PUT", `/user/consumer/${consumer.id}`, { token: consumer.token, json: { email: "", password: "second-pw", currentPassword } });
  assert.equal((await change("wrong")).status, 403);
  assert.equal((await change("first-pw")).status, 200);
  assert.equal((await login("consumer", "CO@example.test", "second-pw")).status, 200);

  assert.equal((await call("DELETE", `/video/${id}`, { token: uploader.token })).status, 200);
  assert.deepEqual(await objects(), []);
  assert.equal(await db.collection("videos").countDocuments(), 0);
});
