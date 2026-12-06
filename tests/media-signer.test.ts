import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isSafeMediaFilename,
  MediaUrlSigner,
  shortBufferDigest,
  verifyBearerToken,
} from "../src/utils/media-signer.js";

describe("media-signer utilities", () => {
  it("validates safe media filenames and blocks traversal", () => {
    assert.equal(isSafeMediaFilename("flow_1234abcd_job_1.mp4"), true);
    assert.equal(isSafeMediaFilename("scene.mp4"), true);
    assert.equal(isSafeMediaFilename(""), false);
    assert.equal(isSafeMediaFilename("."), false);
    assert.equal(isSafeMediaFilename(".."), false);
    assert.equal(isSafeMediaFilename("../secret.env"), false);
    assert.equal(isSafeMediaFilename("sub/file.mp4"), false);
    assert.equal(isSafeMediaFilename("sub\\file.mp4"), false);
    assert.equal(isSafeMediaFilename("bad\0name.mp4"), false);
  });

  it("signs and verifies valid media URLs", () => {
    const signer = new MediaUrlSigner("super-secret-signing-key-1234", "https://flow.example.com", 60);
    const signed = signer.signFilename("clip_01.mp4");
    const parsed = new URL(signed.url);
    assert.equal(parsed.pathname, "/media/clip_01.mp4");
    const exp = parsed.searchParams.get("exp") ?? undefined;
    const sig = parsed.searchParams.get("sig") ?? undefined;

    assert.equal(signer.verify("clip_01.mp4", exp, sig), true);
    assert.equal(signer.verify("clip_02.mp4", exp, sig), false);
  });

  it("rejects expired, tampered, non-numeric exp, or malformed hex signatures", () => {
    const signer = new MediaUrlSigner("super-secret-signing-key-1234", "https://flow.example.com", 60);
    const signed = signer.signFilename("clip_01.mp4");
    const parsed = new URL(signed.url);
    const exp = parsed.searchParams.get("exp")!;
    const sig = parsed.searchParams.get("sig")!;

    assert.equal(signer.verify("clip_01.mp4", String(Math.floor(Date.now() / 1000) - 5), sig), false);
    assert.equal(signer.verify("clip_01.mp4", `${exp}abc`, sig), false);
    assert.equal(signer.verify("clip_01.mp4", exp, "not-hex"), false);
    assert.equal(signer.verify("clip_01.mp4", exp, `${sig.slice(0, -1)}${sig.endsWith("0") ? "1" : "0"}`), false);
    assert.equal(signer.verify("../clip_01.mp4", exp, sig), false);
  });

  it("computes stable short SHA-256 digests and verifies bearer tokens safely", () => {
    const digest = shortBufferDigest(Buffer.from("google-flow-mcp"));
    assert.equal(digest.length, 8);
    assert.match(digest, /^[0-9a-f]{8}$/);

    assert.equal(verifyBearerToken("Bearer secret-token-123", "secret-token-123"), true);
    assert.equal(verifyBearerToken("Bearer wrong-token-123", "secret-token-123"), false);
    assert.equal(verifyBearerToken("Basic secret-token-123", "secret-token-123"), false);
    assert.equal(verifyBearerToken(undefined, "secret-token-123"), false);
    assert.equal(verifyBearerToken(undefined, ""), true);
  });
});
