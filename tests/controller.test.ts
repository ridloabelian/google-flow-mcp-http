import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { CdpSessionManager } from "../src/browser/cdp-manager.js";
import { loadConfig } from "../src/config.js";
import { buildFfmpegSceneArgs, GoogleFlowController } from "../src/flow/controller.js";
import { FlowJobQueue } from "../src/queue/job-queue.js";
import { MediaUrlSigner } from "../src/utils/media-signer.js";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const tempDirs: string[] = [];

function createTestEnv(overrides: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-ctrl-"));
  tempDirs.push(dir);
  const config = loadConfig(
    {
      FLOW_OUTPUT_DIR: path.join(dir, "exports"),
      FLOW_STATE_DIR: path.join(dir, "state"),
      FLOW_SELECTORS_PATH: path.resolve("config/selectors.map.json"),
      FLOW_ACTION_DELAY_MS: "0",
      FLOW_POLL_INTERVAL_MS: "10",
      FLOW_JOB_TIMEOUT_MS: "500",
      PUBLIC_BASE_URL: "https://flow.example.com",
      FLOW_MEDIA_SIGNING_SECRET: "test-signing-secret-1234567890abcdef",
      ...overrides,
    },
    { skipDotEnv: true },
  );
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
  return { dir, config, queue, signer };
}

function createFakePage(options: {
  initialUrl?: string;
  initialTileUrls?: string[];
  tilesAfterTrigger?: string[];
  quotedCredits?: number;
  pollTicksBeforeReady?: number;
}) {
  let currentUrl = options.initialUrl ?? "https://flow.google.com/project/1";
  let triggered = false;
  let polls = 0;
  const navigatedUrls: string[] = [];
  const downloads: string[] = [];

  const page = {
    url: () => currentUrl,
    goto: async (url: string) => {
      currentUrl = url;
      navigatedUrls.push(url);
    },
    locator: (_selector: string) => {
      const currentTiles = () => {
        if (!triggered) return options.initialTileUrls ?? [];
        polls += 1;
        return polls >= (options.pollTicksBeforeReady ?? 1)
          ? (options.tilesAfterTrigger ?? options.initialTileUrls ?? [])
          : (options.initialTileUrls ?? []);
      };
      return {
        last: () => ({
          waitFor: async () => undefined,
          click: async () => undefined,
          fill: async () => undefined,
          press: async () => {
            triggered = true;
          },
        }),
        first: () => ({
          count: async () => 0,
          setInputFiles: async () => undefined,
        }),
        count: async () => currentTiles().length,
        nth: () => ({ hover: async () => undefined }),
      };
    },
    waitForEvent: async () => {
      throw new Error("no filechooser");
    },
    keyboard: {
      press: async () => undefined,
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, arg?: unknown) => {
      const src = fn.toString();
      if (src.includes("querySelectorAll(sel)")) {
        const list = !triggered
          ? (options.initialTileUrls ?? [])
          : polls >= (options.pollTicksBeforeReady ?? 1)
            ? (options.tilesAfterTrigger ?? options.initialTileUrls ?? [])
            : (options.initialTileUrls ?? []);
        // Simulate deduplication & relative URL resolution cleanly
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of list) {
          const abs = new URL(item, "https://flow.google.com").href;
          if (!seen.has(abs)) {
            seen.add(abs);
            out.push(abs);
          }
        }
        return out;
      }
      if (src.includes("document.body?.innerText") && src.includes("credit")) {
        return options.quotedCredits ?? 20;
      }
      if (src.includes("button, [role='button']")) {
        if (typeof arg === "string" && arg.includes("arrow_forward")) {
          triggered = true;
        }
        return true;
      }
      if (src.includes("[role='menuitem']")) {
        return true;
      }
      if (src.includes("videoSel")) {
        return [];
      }
      return null;
    },
    context: () => ({
      request: {
        get: async (url: string) => {
          downloads.push(url);
          return {
            ok: () => true,
            status: () => 200,
            body: async () => Buffer.from(`media:${url}`),
          };
        },
      },
    }),
  };

  return {
    page,
    navigatedUrls,
    downloads,
    setTriggered: (val: boolean) => {
      triggered = val;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("buildFfmpegSceneArgs", () => {
  it("normalizes single-clip exports without concat filter", () => {
    const args = buildFfmpegSceneArgs(
      [{ path: "/tmp/a.mp4", width: 1280, height: 720, durationSec: 4, hasAudio: true }],
      "/tmp/out.mp4",
      { fps: 30 },
    );
    const filter = args[args.indexOf("-filter_complex") + 1];
    assert.ok(filter.includes("scale=1280:720"));
    assert.ok(!filter.includes("concat="));
    assert.ok(args.includes("-c:a"));
    assert.ok(args.includes("aac"));
  });

  it("synthesizes silent audio for mixed audio/silent multi-clip scenes", () => {
    const args = buildFfmpegSceneArgs(
      [
        { path: "/tmp/a.mp4", width: 1920, height: 1080, durationSec: 4.5, hasAudio: true },
        { path: "/tmp/b.mp4", width: 720, height: 1280, durationSec: 3, hasAudio: false },
      ],
      "/tmp/out.mp4",
      { fps: 24, width: 1280, height: 720 },
    );
    const filter = args[args.indexOf("-filter_complex") + 1];
    assert.ok(filter.includes("anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=3[a1]"));
    assert.ok(filter.includes("[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]"));
    assert.ok(args.includes("192k"));
  });

  it("omits audio stream when all clips are silent", () => {
    const args = buildFfmpegSceneArgs(
      [
        { path: "/tmp/a.mp4", hasAudio: false },
        { path: "/tmp/b.mp4", hasAudio: false },
      ],
      "/tmp/out.mp4",
    );
    const filter = args[args.indexOf("-filter_complex") + 1];
    assert.ok(filter.includes("[v0][v1]concat=n=2:v=1:a=0[outv]"));
    assert.equal(args.includes("-c:a"), false);
  });
});

describe("GoogleFlowController", () => {
  it("supports dryRun without recording credits or triggering generation", async () => {
    const { config, queue, signer } = createTestEnv();
    const fake = createFakePage({ quotedCredits: 20 });
    const fakeCdp = {
      runDoctor: async () => ({ cdpReachable: true, totalPageTargets: 1, closedHungTargets: [] }),
      ensureWorkerPage: async () => ({ context: {}, page: fake.page }),
      captureFailureScreenshot: async () => undefined,
    } as unknown as CdpSessionManager;

    const controller = new GoogleFlowController(config, fakeCdp, queue, signer);
    const res = await controller.generateMedia({
      kind: "video",
      prompt: "cinematic drone shot",
      dryRun: true,
    });

    assert.equal(res.dryRun, true);
    assert.equal("quotedCredits" in res ? res.quotedCredits : null, 20);
    assert.equal(queue.getQueueMetrics().todaySpentCredits, 0);
    assert.equal(fake.downloads.length, 0);
  });

  it("deduplicates baseline tile URLs, diffs new relative tiles, and downloads outputs", async () => {
    const { config, queue, signer } = createTestEnv();
    const fake = createFakePage({
      initialTileUrls: ["/asb/old-1", "/asb/old-1"],
      tilesAfterTrigger: ["/asb/new-1", "/asb/new-1", "/asb/old-1"],
      quotedCredits: 20,
    });
    const fakeCdp = {
      runDoctor: async () => ({ cdpReachable: true, totalPageTargets: 1, closedHungTargets: [] }),
      ensureWorkerPage: async () => ({ context: {}, page: fake.page }),
      captureFailureScreenshot: async () => undefined,
    } as unknown as CdpSessionManager;

    const controller = new GoogleFlowController(config, fakeCdp, queue, signer);
    const res = await controller.generateMedia({
      kind: "video",
      prompt: "neon street rain",
      projectUrl: "https://flow.google.com/project/1",
    });

    assert.equal(res.dryRun, false);
    assert.equal("job" in res ? res.job.outputs.length : 0, 1);
    assert.deepEqual(fake.downloads, ["https://flow.google.com/asb/new-1"]);
    assert.equal(queue.getQueueMetrics().todaySpentCredits, 20);
  });

  it("resumes interrupted jobs safely without double-charging credits and skips already-completed jobs", async () => {
    const { config, queue, signer } = createTestEnv();
    const fake = createFakePage({
      initialUrl: "https://flow.google.com",
      initialTileUrls: ["/asb/old-1"],
      tilesAfterTrigger: ["/asb/resumed-clip", "/asb/old-1"],
      quotedCredits: 20,
    });
    fake.setTriggered(true);

    const fakeCdp = {
      runDoctor: async () => ({ cdpReachable: true, totalPageTargets: 1, closedHungTargets: [] }),
      ensureWorkerPage: async () => ({ context: {}, page: fake.page }),
      captureFailureScreenshot: async () => undefined,
    } as unknown as CdpSessionManager;

    const controller = new GoogleFlowController(config, fakeCdp, queue, signer);

    const job = queue.createJobRecord({
      kind: "video",
      prompt: "resume test",
      model: "Veo 3.1 Fast",
      aspectRatio: "16:9",
      projectUrl: "https://flow.google.com/project/resume-99",
    });
    job.status = "failed";
    job.quotedCredits = 20;
    job.baselineMediaUrls = ["https://flow.google.com/asb/old-1"];
    job.baselineTileCount = 1;
    queue.recordJobCreditSpendOnce(job);

    const resumed = await controller.generateMedia({
      kind: "video",
      prompt: "resume test",
      resumeJobId: job.jobId,
    });

    assert.equal("resumed" in resumed ? resumed.resumed : false, true);
    assert.equal("alreadyCompleted" in resumed ? resumed.alreadyCompleted : true, false);
    assert.deepEqual(fake.navigatedUrls, ["https://flow.google.com/project/resume-99"]);
    assert.deepEqual(fake.downloads, ["https://flow.google.com/asb/resumed-clip"]);
    assert.equal(queue.getQueueMetrics().todaySpentCredits, 20);

    // Calling resumeJobId again when completed returns cached output with fresh signed URL
    const secondResume = await controller.generateMedia({
      kind: "video",
      prompt: "resume test",
      resumeJobId: job.jobId,
    });
    assert.equal("alreadyCompleted" in secondResume ? secondResume.alreadyCompleted : false, true);
    assert.equal(fake.downloads.length, 1);
  });

  it("auto-refreshes expired signed URLs in getJobStatus and listHistory", async () => {
    const { config, queue, signer } = createTestEnv();
    const fake = createFakePage({});
    const fakeCdp = {
      runDoctor: async () => ({ cdpReachable: true, totalPageTargets: 1, closedHungTargets: [] }),
      ensureWorkerPage: async () => ({ context: {}, page: fake.page }),
      captureFailureScreenshot: async () => undefined,
    } as unknown as CdpSessionManager;

    const controller = new GoogleFlowController(config, fakeCdp, queue, signer);
    const filename = "flow_deadbeef_job_1.mp4";
    const localPath = path.join(config.outputDirAbs, filename);
    fs.writeFileSync(localPath, Buffer.from("mp4-data"));

    const job = queue.createJobRecord({
      kind: "video",
      prompt: "expired url refresh",
      model: "Veo 3.1 Fast",
      aspectRatio: "16:9",
      projectUrl: "https://flow.google.com",
    });
    job.status = "completed";
    job.outputs = [
      {
        filename,
        localPath,
        downloadUrl: "https://flow.example.com/media/flow_deadbeef_job_1.mp4?exp=1000&sig=00",
        expiresAt: "1970-01-01T00:16:40.000Z",
        bytes: 8,
      },
    ];
    queue.saveJob(job);

    const status = controller.getJobStatus(job.jobId);
    const refreshedUrl = new URL(status.job.outputs[0].downloadUrl);
    assert.equal(
      signer.verify(
        filename,
        refreshedUrl.searchParams.get("exp") ?? undefined,
        refreshedUrl.searchParams.get("sig") ?? undefined,
      ),
      true,
    );

    const history = await controller.listHistory(5);
    const histUrl = new URL(history.recentServerJobs[0].outputs[0].downloadUrl);
    assert.equal(
      signer.verify(
        filename,
        histUrl.searchParams.get("exp") ?? undefined,
        histUrl.searchParams.get("sig") ?? undefined,
      ),
      true,
    );
  });

  it("uploads reference images via URL when private URLs are allowed", async () => {
    const { config, queue, signer } = createTestEnv({
      FLOW_ALLOW_PRIVATE_REFERENCE_URLS: "true",
    });
    const fakeCdp = {} as unknown as CdpSessionManager;
    const controller = new GoogleFlowController(config, fakeCdp, queue, signer);

    const srv = http.createServer((_req, res) => {
      res.setHeader("Content-Type", "image/png");
      res.end(SAMPLE_PNG);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as { port: number };

    try {
      const saved = await controller.uploadReferenceImage({
        imageUrl: `http://127.0.0.1:${addr.port}/ref.png`,
      });
      assert.equal(saved.mimeType, "image/png");
      assert.equal(fs.existsSync(saved.localPath), true);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
