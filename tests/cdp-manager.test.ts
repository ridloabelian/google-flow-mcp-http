import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { CdpSessionManager, isPrivateOrLoopbackCdpHost } from "../src/browser/cdp-manager.js";
import { loadConfig } from "../src/config.js";

const tempDirs: string[] = [];

function makeTempConfig(cdpUrl: string, allowRemote = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-cdp-"));
  tempDirs.push(dir);
  return loadConfig(
    {
      FLOW_CDP_URL: cdpUrl,
      FLOW_ALLOW_REMOTE_CDP: String(allowRemote),
      FLOW_OUTPUT_DIR: path.join(dir, "exports"),
      FLOW_STATE_DIR: path.join(dir, "state"),
      FLOW_SELECTORS_PATH: path.resolve("config/selectors.map.json"),
    },
    { skipDotEnv: true },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CdpSessionManager", () => {
  it("validates private/Docker CDP hosts and rejects public hosts by default", () => {
    assert.equal(isPrivateOrLoopbackCdpHost("127.0.0.1"), true);
    assert.equal(isPrivateOrLoopbackCdpHost("chrome-flow"), true);
    assert.equal(isPrivateOrLoopbackCdpHost("[::1]"), true);
    assert.equal(isPrivateOrLoopbackCdpHost("172.18.0.5"), true);
    assert.equal(isPrivateOrLoopbackCdpHost("172.32.0.5"), false);
    assert.equal(isPrivateOrLoopbackCdpHost("8.8.8.8"), false);

    assert.throws(() => new CdpSessionManager(makeTempConfig("http://8.8.8.8:9222")), /UNSAFE_CDP_HOST/);
    assert.doesNotThrow(() => new CdpSessionManager(makeTempConfig("http://8.8.8.8:9222", true)));
  });

  it("reports unreachable CDP cleanly without throwing", async () => {
    const cdp = new CdpSessionManager(makeTempConfig("http://127.0.0.1:1"));
    const report = await cdp.runDoctor(false, 400);
    assert.equal(report.cdpReachable, false);
    assert.equal(report.totalPageTargets, 0);
    assert.deepEqual(report.closedHungTargets, []);
  });

  it("inspects mock CDP targets and closes crashed Aw, Snap! tabs when requested", async () => {
    const closedTargets: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/json/version") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ Browser: "Chrome/132.0.0.0" }));
        return;
      }
      if (req.url === "/json/list") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify([
            { id: "tab-ok", type: "page", title: "Google Flow", url: "https://flow.google.com" },
            { id: "tab-crashed", type: "page", title: "Aw, Snap!", url: "chrome://crash" },
            { id: "sw-1", type: "service_worker", title: "SW", url: "https://flow.google.com/sw.js" },
          ]),
        );
        return;
      }
      if (req.url?.startsWith("/json/close/")) {
        closedTargets.push(req.url.replace("/json/close/", ""));
        res.end("Target is closing");
        return;
      }
      res.statusCode = 404;
      res.end("Not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };

    try {
      const cdp = new CdpSessionManager(makeTempConfig(`http://127.0.0.1:${addr.port}`));
      const report = await cdp.runDoctor(true, 1000);
      assert.equal(report.cdpReachable, true);
      assert.equal(report.browserVersion, "Chrome/132.0.0.0");
      assert.equal(report.totalPageTargets, 2);
      assert.deepEqual(report.closedHungTargets, ["tab-crashed"]);
      assert.deepEqual(closedTargets, ["tab-crashed"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
