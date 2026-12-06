import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  isLoopbackHost,
  loadConfig,
  loadDotEnvFile,
  parseDotEnvContent,
} from "../src/config.js";
import { FlowJobQueue } from "../src/queue/job-queue.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("config and .env loading", () => {
  it("parses .env content with quotes, export prefixes, and inline comments", () => {
    const parsed = parseDotEnvContent(`
      # comment line
      export HOST=0.0.0.0
      PORT=3200 # inline comment
      FLOW_MCP_AUTH_TOKEN="abc123#kept"
      SINGLE='hello world'
    `);

    assert.equal(parsed.HOST, "0.0.0.0");
    assert.equal(parsed.PORT, "3200");
    assert.equal(parsed.FLOW_MCP_AUTH_TOKEN, "abc123#kept");
    assert.equal(parsed.SINGLE, "hello world");
  });

  it("loads .env without overriding already-set process env vars", () => {
    const dir = makeTempDir("flow-cfg-");
    const envFile = path.join(dir, ".env");
    fs.writeFileSync(envFile, "PORT=4100\nFLOW_MCP_AUTH_TOKEN=from-dotenv\n", "utf-8");

    const env: NodeJS.ProcessEnv = { PORT: "5100" };
    const loaded = loadDotEnvFile(envFile, env);
    assert.equal(loaded, true);
    assert.equal(env.PORT, "5100");
    assert.equal(env.FLOW_MCP_AUTH_TOKEN, "from-dotenv");
  });

  it("creates required state/output/uploads dirs and defaults HOST to 127.0.0.1", () => {
    const dir = makeTempDir("flow-dirs-");
    const cfg = loadConfig(
      {
        FLOW_OUTPUT_DIR: path.join(dir, "exports"),
        FLOW_STATE_DIR: path.join(dir, "state"),
        FLOW_SELECTORS_PATH: path.resolve("config/selectors.map.json"),
      },
      { skipDotEnv: true },
    );

    assert.equal(cfg.HOST, "127.0.0.1");
    assert.equal(cfg.FLOW_ALLOW_INSECURE_NO_AUTH, false);
    assert.equal(cfg.FLOW_MAX_REFERENCE_BYTES, 15_728_640);
    assert.equal(fs.existsSync(cfg.outputDirAbs), true);
    assert.equal(fs.existsSync(cfg.uploadsDirAbs), true);
    assert.equal(fs.existsSync(path.join(cfg.stateDirAbs, "jobs")), true);
    assert.equal(fs.existsSync(path.join(cfg.stateDirAbs, "screenshots")), true);
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
  });
});

describe("FlowJobQueue", () => {
  it("serializes concurrent tasks strictly via enqueueExclusive", async () => {
    const dir = makeTempDir("flow-queue-");
    const queue = new FlowJobQueue(dir, 25, 100);
    const events: string[] = [];

    const p1 = queue.enqueueExclusive("job_1", async () => {
      events.push("start-1");
      await new Promise((r) => setTimeout(r, 30));
      events.push("end-1");
      return 1;
    });

    const p2 = queue.enqueueExclusive("job_2", async () => {
      events.push("start-2");
      events.push("end-2");
      return 2;
    });

    assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
    assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2"]);
  });

  it("enforces per-call and daily credit caps and prevents double recording", () => {
    const dir = makeTempDir("flow-credits-");
    const queue = new FlowJobQueue(dir, 25, 30);

    assert.throws(() => queue.assertCreditBudget(30), /CREDIT_CAP_EXCEEDED/);
    queue.assertCreditBudget(20);

    const job = queue.createJobRecord({
      kind: "video",
      prompt: "test prompt",
      model: "Veo 3.1 Fast",
      aspectRatio: "16:9",
      projectUrl: "https://flow.google.com",
    });
    job.quotedCredits = 20;

    assert.equal(queue.recordJobCreditSpendOnce(job), true);
    assert.equal(queue.recordJobCreditSpendOnce(job), false);
    assert.equal(queue.getQueueMetrics().todaySpentCredits, 20);

    assert.throws(() => queue.assertCreditBudget(15), /DAILY_CREDIT_CAP_EXCEEDED/);
  });

  it("survives corrupted job and ledger JSON files gracefully", () => {
    const dir = makeTempDir("flow-corrupt-");
    fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
    const queue = new FlowJobQueue(dir, 25, 200);

    const valid = queue.createJobRecord({
      kind: "image",
      prompt: "valid",
      model: "Nano Banana 2",
      aspectRatio: "16:9",
      projectUrl: "https://flow.google.com",
    });

    fs.writeFileSync(path.join(dir, "jobs", "broken.json"), "{not-valid-json", "utf-8");
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(dir, `credits-${today}.json`), "{broken", "utf-8");

    assert.equal(queue.getJob("broken"), null);
    assert.equal(queue.getJob("../etc/passwd"), null);
    const recent = queue.listRecentJobs(10);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].jobId, valid.jobId);
    assert.equal(queue.getQueueMetrics().todaySpentCredits, 0);
  });
});
