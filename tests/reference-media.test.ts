import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  assertSafeReferenceUrl,
  detectImageFormat,
  fetchReferenceImageUrl,
  isPrivateIpAddress,
  saveReferenceImageBase64,
} from "../src/utils/reference-media.js";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const SAMPLE_WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
]);
const SAMPLE_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00", "binary");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("reference-media utilities", () => {
  it("detects PNG, JPEG, WebP, and GIF magic bytes and rejects arbitrary payloads", () => {
    assert.deepEqual(detectImageFormat(SAMPLE_PNG), { ext: "png", mimeType: "image/png" });
    assert.deepEqual(detectImageFormat(SAMPLE_JPEG), { ext: "jpg", mimeType: "image/jpeg" });
    assert.deepEqual(detectImageFormat(SAMPLE_WEBP), { ext: "webp", mimeType: "image/webp" });
    assert.deepEqual(detectImageFormat(SAMPLE_GIF), { ext: "gif", mimeType: "image/gif" });
    assert.equal(detectImageFormat(Buffer.from("<html>not an image</html>")), null);
  });

  it("identifies private/loopback IPv4 and IPv6 addresses accurately", () => {
    assert.equal(isPrivateIpAddress("127.0.0.1"), true);
    assert.equal(isPrivateIpAddress("10.1.2.3"), true);
    assert.equal(isPrivateIpAddress("172.16.0.1"), true);
    assert.equal(isPrivateIpAddress("172.31.255.254"), true);
    assert.equal(isPrivateIpAddress("172.32.0.1"), false);
    assert.equal(isPrivateIpAddress("192.168.1.10"), true);
    assert.equal(isPrivateIpAddress("169.254.169.254"), true);
    assert.equal(isPrivateIpAddress("::1"), true);
    assert.equal(isPrivateIpAddress("fc00::1"), true);
    assert.equal(isPrivateIpAddress("fe80::1"), true);
    assert.equal(isPrivateIpAddress("::ffff:127.0.0.1"), true);
    assert.equal(isPrivateIpAddress("8.8.8.8"), false);
    assert.equal(isPrivateIpAddress("2606:4700:4700::1111"), false);
  });

  it("blocks SSRF private/local reference URLs unless explicitly permitted", async () => {
    await assert.rejects(
      assertSafeReferenceUrl("http://169.254.169.254/latest/meta-data", false),
      /UNSAFE_REFERENCE_URL/,
    );
    await assert.rejects(
      assertSafeReferenceUrl("https://127.0.0.1/test.png", false),
      /UNSAFE_REFERENCE_URL/,
    );
    await assert.rejects(
      assertSafeReferenceUrl("https://localhost/test.png", false),
      /UNSAFE_REFERENCE_URL/,
    );
    await assert.rejects(
      assertSafeReferenceUrl("http://example.com/test.png", false),
      /UNSAFE_REFERENCE_URL/,
    );

    const allowed = await assertSafeReferenceUrl("http://127.0.0.1:8080/test.png", true);
    assert.equal(allowed.hostname, "127.0.0.1");
  });

  it("saves and deduplicates base64 PNG uploads and enforces byte limits", () => {
    const dir = makeTempDir("flow-upload-");
    const first = saveReferenceImageBase64({
      uploadsDirAbs: dir,
      imageBase64: `data:image/png;base64,${SAMPLE_PNG.toString("base64")}`,
      maxBytes: 1024 * 1024,
    });
    const second = saveReferenceImageBase64({
      uploadsDirAbs: dir,
      imageBase64: SAMPLE_PNG.toString("base64"),
      maxBytes: 1024 * 1024,
    });

    assert.equal(first.filename, second.filename);
    assert.equal(first.mimeType, "image/png");
    assert.equal(fs.existsSync(first.localPath), true);

    assert.throws(
      () =>
        saveReferenceImageBase64({
          uploadsDirAbs: dir,
          imageBase64: SAMPLE_PNG.toString("base64"),
          maxBytes: 10,
        }),
      /REFERENCE_TOO_LARGE/,
    );

    assert.throws(
      () =>
        saveReferenceImageBase64({
          uploadsDirAbs: dir,
          imageBase64: Buffer.from("plain text").toString("base64"),
          maxBytes: 1024,
        }),
      /INVALID_REFERENCE_IMAGE/,
    );
  });

  it("fetches reference images from HTTP with redirect and size enforcement", async () => {
    const dir = makeTempDir("flow-fetch-");
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.statusCode = 302;
        res.setHeader("Location", "/image.png");
        res.end();
        return;
      }
      if (req.url === "/image.png") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "image/png");
        res.end(SAMPLE_PNG);
        return;
      }
      if (req.url === "/huge.png") {
        res.statusCode = 200;
        res.end(Buffer.alloc(4096, 0x41));
        return;
      }
      res.statusCode = 404;
      res.end("missing");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await assert.rejects(
        fetchReferenceImageUrl({
          uploadsDirAbs: dir,
          url: `${baseUrl}/image.png`,
          maxBytes: 1024 * 1024,
          allowPrivateUrls: false,
        }),
        /UNSAFE_REFERENCE_URL/,
      );

      const saved = await fetchReferenceImageUrl({
        uploadsDirAbs: dir,
        url: `${baseUrl}/redirect`,
        maxBytes: 1024 * 1024,
        allowPrivateUrls: true,
      });
      assert.equal(saved.mimeType, "image/png");
      assert.equal(saved.bytes, SAMPLE_PNG.byteLength);

      await assert.rejects(
        fetchReferenceImageUrl({
          uploadsDirAbs: dir,
          url: `${baseUrl}/huge.png`,
          maxBytes: 512,
          allowPrivateUrls: true,
        }),
        /REFERENCE_TOO_LARGE/,
      );

      await assert.rejects(
        fetchReferenceImageUrl({
          uploadsDirAbs: dir,
          url: `${baseUrl}/missing.png`,
          maxBytes: 1024,
          allowPrivateUrls: true,
        }),
        /REFERENCE_FETCH_FAILED/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
