// Preloaded by live.test.js: points the SDK at the local S3 emulator without changing the app.
import AWS from "aws-sdk";
AWS.config.update({ endpoint: process.env.S3_ENDPOINT, s3ForcePathStyle: true });
