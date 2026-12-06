import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { CdpSessionManager } from "../src/browser/cdp-manager.js";
import { loadConfig } from "../src/config.js";
import { GoogleFlowController } from "../src/flow/controller.js";
import { FlowJobQueue } from "../src/queue/job-queue.js";
import { createFlowHttpApp } from "../src/server/http-app.js";
import { MediaUrlSigner } from "../src/utils/media-signer.js";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const tempDirs: string[] = [];

async function parseMcpBody(res: Response) {
  const ct = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  if (ct.includes("text/event-stream")) {
    const lines = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    return lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : {};
  }
  return raw ? JSON.parse(raw) : {};
}

async function startTestServer(envOverrides: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-http-"));
  tempDirs.push(dir);
  const config = loadConfig(
    {
      HOST: "127.0.0.1",
      PORT: "3100",
      PUBLIC_BASE_URL: "http://127.0.0.1:3100",
      FLOW_MCP_AUTH_TOKEN: "test-bearer-token-123456",
      FLOW_MEDIA_SIGNING_SECRET: "test-hmac-secret-1234567890abcdef",
      FLOW_ALLOWED_HOSTS: "127.0.0.1,localhost",
      FLOW_OUTPUT_DIR: path.join(dir, "exports"),
      FLOW_STATE_DIR: path.join(dir, "state"),
      FLOW_SELECTORS_PATH: path.resolve("config/selectors.map.json"),
      ...envOverrides,
    },
    { skipDotEnv: true },
  );

  const cdp = {
    runDoctor: async () => ({
      cdpReachable: false,
      totalPageTargets: 0,
      closedHungTargets: [],
    }),
    gracefulDetach: async () => undefined,
  } as unknown as CdpSessionManager;

  const queue = new FlowJobQueue(
    config.stateDirAbs,
    config.FLOW_MAX_CREDITS_PER_CALL,
    config.FLOW_DAILY_CREDIT_CAP,
  );
  const signer = new MediaUrlSigner(
    config.FLOW_MEDIA_SIGNING_SECRET,
    config.PUBLIC_BASE_URL,
    config.FLOW_MEDIA_URL_TTL_SECONDS,
  );
  const flow = new GoogleFlowController(config, cdp, queue, signer);
  const handle = createFlowHttpApp({ config, cdp, flow, queue, signer });

  const server = http.createServer(handle.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    config,
    signer,
    baseUrl,
    stop: async () => {
      await handle.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function rawHttpRequest(
  baseUrl: string,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  const target = new URL(reqPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("Streamable HTTP MCP Server integration", () => {
  it("enforces Host allowlist, Bearer auth, and loopback /healthz", async () => {
    const srv = await startTestServer({ FLOW_ALLOWED_HOSTS: "mcp.example.com" });
    try {
      // Loopback /healthz bypasses custom allowed-hosts list for Docker healthchecks
      const healthRes = await fetch(`${srv.baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { status: string; cdpReachable: boolean };
      assert.equal(healthBody.status, "ok");

      // Disallowed Host on /mcp returns 403
      const badHostRes = await rawHttpRequest(
        srv.baseUrl,
        "POST",
        "/mcp",
        {
          Host: "evil.example.com",
          "Content-Type": "application/json",
          Authorization: "Bearer test-bearer-token-123456",
        },
        "{}",
      );
      assert.equal(badHostRes.status, 403);

      // Disallowed Host on /healthz also returns 403
      const badHealthHostRes = await rawHttpRequest(srv.baseUrl, "GET", "/healthz", {
        Host: "evil.example.com",
      });
      assert.equal(badHealthHostRes.status, 403);

      // Allowed Host without valid Bearer token returns 401
      const noAuthRes = await rawHttpRequest(
        srv.baseUrl,
        "POST",
        "/mcp",
        { Host: "mcp.example.com", "Content-Type": "application/json" },
        "{}",
      );
      assert.equal(noAuthRes.status, 401);
    } finally {
      await srv.stop();
    }
  });

  it("handles stateful MCP lifecycle, 11 tools, upload_reference, and 404 after DELETE", async () => {
    const srv = await startTestServer();
    try {
      const headers = {
        Host: "127.0.0.1",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer test-bearer-token-123456",
      };

      const initRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "unit-test", version: "1.1.0" },
          },
        }),
      });
      assert.equal(initRes.status, 200);
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId);

      const sessionHeaders = { ...headers, "Mcp-Session-Id": sessionId };

      const notifRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      assert.equal(notifRes.status, 202);

      const listRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      assert.equal(listRes.status, 200);
      const listBody = await parseMcpBody(listRes);
      const names = (listBody.result.tools as Array<{ name: string }>).map((t) => t.name);
      assert.equal(names.length, 11);
      assert.ok(names.includes("flow_upload_reference"));

      const statusRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "flow_status", arguments: {} },
        }),
      });
      assert.equal(statusRes.status, 200);
      const statusBody = await parseMcpBody(statusRes);
      const statusJson = JSON.parse(statusBody.result.content[0].text);
      assert.equal(statusJson.cdpReachable, false);

      const uploadToolRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "flow_upload_reference",
            arguments: { imageBase64: SAMPLE_PNG.toString("base64") },
          },
        }),
      });
      assert.equal(uploadToolRes.status, 200);
      const uploadBody = await parseMcpBody(uploadToolRes);
      const uploadJson = JSON.parse(uploadBody.result.content[0].text);
      assert.equal(uploadJson.ok, true);
      assert.equal(uploadJson.mimeType, "image/png");
      assert.equal(fs.existsSync(uploadJson.localPath), true);

      // Unknown session ID returns 404 per MCP Streamable HTTP spec
      const unknownGet = await fetch(`${srv.baseUrl}/mcp`, {
        method: "GET",
        headers: { ...headers, "Mcp-Session-Id": "does-not-exist" },
      });
      assert.equal(unknownGet.status, 404);

      const delRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "DELETE",
        headers: sessionHeaders,
      });
      assert.equal(delRes.status, 200);

      const postAfterDelete = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
      });
      assert.equal(postAfterDelete.status, 404);
    } finally {
      await srv.stop();
    }
  });

  it("supports stateless HTTP mode and rejects GET /mcp with 405", async () => {
    const srv = await startTestServer({ FLOW_STATELESS_HTTP: "true" });
    try {
      const headers = {
        Host: "127.0.0.1",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer test-bearer-token-123456",
      };

      const initRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "stateless-test", version: "1.1.0" },
          },
        }),
      });
      assert.equal(initRes.status, 200);

      const getRes = await fetch(`${srv.baseUrl}/mcp`, { method: "GET", headers });
      assert.equal(getRes.status, 405);
    } finally {
      await srv.stop();
    }
  });

  it("serves HMAC-signed media downloads and handles POST /uploads", async () => {
    const srv = await startTestServer();
    try {
      const mediaFile = "sample_clip.mp4";
      fs.writeFileSync(path.join(srv.config.outputDirAbs, mediaFile), Buffer.from("fake-mp4"));
      const signed = srv.signer.signFilename(mediaFile);
      const parsed = new URL(signed.url);

      const okRes = await fetch(`${srv.baseUrl}${parsed.pathname}${parsed.search}`, {
        headers: { Host: "127.0.0.1" },
      });
      assert.equal(okRes.status, 200);
      assert.equal(await okRes.text(), "fake-mp4");

      const badSigRes = await fetch(`${srv.baseUrl}${parsed.pathname}?exp=9999999999&sig=${"0".repeat(64)}`, {
        headers: { Host: "127.0.0.1" },
      });
      assert.equal(badSigRes.status, 403);

      const missingSigned = srv.signer.signFilename("missing.mp4");
      const missingParsed = new URL(missingSigned.url);
      const missingRes = await fetch(`${srv.baseUrl}${missingParsed.pathname}${missingParsed.search}`, {
        headers: { Host: "127.0.0.1" },
      });
      assert.equal(missingRes.status, 404);

      const unauthUpload = await fetch(`${srv.baseUrl}/uploads`, {
        method: "POST",
        headers: { Host: "127.0.0.1", "Content-Type": "application/json" },
        body: JSON.stringify({ imageBase64: SAMPLE_PNG.toString("base64") }),
      });
      assert.equal(unauthUpload.status, 401);

      const badUpload = await fetch(`${srv.baseUrl}/uploads`, {
        method: "POST",
        headers: {
          Host: "127.0.0.1",
          "Content-Type": "application/json",
          Authorization: "Bearer test-bearer-token-123456",
        },
        body: JSON.stringify({ imageBase64: Buffer.from("not-an-image").toString("base64") }),
      });
      assert.equal(badUpload.status, 400);

      const okUpload = await fetch(`${srv.baseUrl}/uploads`, {
        method: "POST",
        headers: {
          Host: "127.0.0.1",
          "Content-Type": "application/json",
          Authorization: "Bearer test-bearer-token-123456",
        },
        body: JSON.stringify({ imageBase64: SAMPLE_PNG.toString("base64") }),
      });
      assert.equal(okUpload.status, 201);
      const uploadJson = (await okUpload.json()) as { ok: boolean; localPath: string; mimeType: string };
      assert.equal(uploadJson.ok, true);
      assert.equal(uploadJson.mimeType, "image/png");
      assert.equal(fs.existsSync(uploadJson.localPath), true);
    } finally {
      await srv.stop();
    }
  });
});
