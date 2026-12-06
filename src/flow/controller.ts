import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Page } from "playwright-core";
import { loadSelectorMap, type AppConfig, type SelectorMap } from "../config.js";
import type { CdpSessionManager } from "../browser/cdp-manager.js";
import type { FlowJobQueue, FlowJobRecord } from "../queue/job-queue.js";
import {
  isSafeMediaFilename,
  MediaUrlSigner,
  shortBufferDigest,
} from "../utils/media-signer.js";
import {
  fetchReferenceImageUrl,
  saveReferenceImageBase64,
  validateLocalReferencePath,
  type SavedReferenceImage,
} from "../utils/reference-media.js";

const execFileAsync = promisify(execFile);

export type ProgressCallback = (msg: string) => Promise<void>;

export type SceneResolution = "auto" | "1920x1080" | "1280x720" | "1080x1920" | "1080x1080";

export interface ClipProbeInfo {
  path: string;
  width?: number;
  height?: number;
  durationSec?: number;
  hasAudio: boolean;
}

export interface GenerateMediaInput {
  kind: "image" | "video";
  prompt: string;
  model?: string;
  aspectRatio?: "16:9" | "9:16" | "1:1" | "4:3" | "3:4";
  count?: number;
  projectUrl?: string;
  referenceImagePaths?: string[];
  referenceImageUrls?: string[];
  dryRun?: boolean;
  maxCredits?: number;
  resumeJobId?: string;
}

function toEvenDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 2) return fallback;
  return Math.max(2, Math.round(value / 2) * 2);
}

export function buildFfmpegSceneArgs(
  clips: ClipProbeInfo[],
  outputAbs: string,
  options?: { fps?: number; width?: number; height?: number },
): string[] {
  if (clips.length === 0) {
    throw new Error("EMPTY_SCENE: At least one MP4 clip is required.");
  }

  const fps = options?.fps ?? 24;
  const firstWithDims = clips.find((c) => c.width && c.height);
  const targetW = toEvenDimension(options?.width ?? firstWithDims?.width ?? 1280, 1280);
  const targetH = toEvenDimension(options?.height ?? firstWithDims?.height ?? 720, 720);
  const anyAudio = clips.some((c) => c.hasAudio);

  const inputArgs: string[] = [];
  const filterParts: string[] = [];

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    inputArgs.push("-i", clip.path);
    filterParts.push(
      `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${i}]`,
    );

    if (anyAudio) {
      if (clip.hasAudio) {
        filterParts.push(
          `[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`,
        );
      } else {
        const dur = Math.max(0.1, clip.durationSec && clip.durationSec > 0 ? clip.durationSec : 5);
        filterParts.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${dur}[a${i}]`,
        );
      }
    }
  }

  const mapArgs: string[] = [];
  if (clips.length === 1) {
    mapArgs.push("-map", "[v0]");
    if (anyAudio) {
      mapArgs.push("-map", "[a0]");
    }
  } else if (anyAudio) {
    const concatInputs = clips.map((_, i) => `[v${i}][a${i}]`).join("");
    filterParts.push(`${concatInputs}concat=n=${clips.length}:v=1:a=1[outv][outa]`);
    mapArgs.push("-map", "[outv]", "-map", "[outa]");
  } else {
    const concatInputs = clips.map((_, i) => `[v${i}]`).join("");
    filterParts.push(`${concatInputs}concat=n=${clips.length}:v=1:a=0[outv]`);
    mapArgs.push("-map", "[outv]");
  }

  const codecArgs = [
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    ...(anyAudio ? ["-c:a", "aac", "-b:a", "192k"] : []),
    "-movflags",
    "+faststart",
  ];

  return [
    "-y",
    ...inputArgs,
    "-filter_complex",
    filterParts.join(";"),
    ...mapArgs,
    ...codecArgs,
    outputAbs,
  ];
}

function parseResolutionOption(
  resolution?: SceneResolution,
): { width?: number; height?: number } {
  if (!resolution || resolution === "auto") return {};
  const match = resolution.match(/^(\d+)x(\d+)$/);
  if (!match) return {};
  return {
    width: Number.parseInt(match[1], 10),
    height: Number.parseInt(match[2], 10),
  };
}

export class GoogleFlowController {
  constructor(
    private readonly config: AppConfig,
    private readonly cdp: CdpSessionManager,
    private readonly queue: FlowJobQueue,
    private readonly signer: MediaUrlSigner,
  ) {}

  private getSelectors(): SelectorMap {
    return loadSelectorMap(this.config.selectorsPathAbs);
  }

  private async delay(ms?: number): Promise<void> {
    const wait = ms ?? this.config.FLOW_ACTION_DELAY_MS;
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  public refreshJobRecord(job: FlowJobRecord): FlowJobRecord {
    return {
      ...job,
      outputs: job.outputs.map((out) => {
        if (
          isSafeMediaFilename(out.filename) &&
          fs.existsSync(path.join(this.config.outputDirAbs, out.filename))
        ) {
          const signed = this.signer.signFilename(out.filename);
          return {
            ...out,
            downloadUrl: signed.url,
            expiresAt: signed.expiresAt,
          };
        }
        return out;
      }),
    };
  }

  public getJobStatus(jobId: string) {
    const record = this.queue.getJob(jobId);
    if (!record) {
      throw new Error(`JOB_NOT_FOUND: Job ${jobId} was not found.`);
    }
    return {
      job: this.refreshJobRecord(record),
      queue: this.queue.getQueueMetrics(),
    };
  }

  public async uploadReferenceImage(input: {
    imageUrl?: string;
    imageBase64?: string;
    filename?: string;
  }): Promise<SavedReferenceImage> {
    const hasUrl = Boolean(input.imageUrl && input.imageUrl.trim());
    const hasBase64 = Boolean(input.imageBase64 && input.imageBase64.trim());

    if (!hasUrl && !hasBase64) {
      throw new Error("INVALID_REFERENCE_INPUT: Provide either imageUrl or imageBase64.");
    }
    if (hasUrl && hasBase64) {
      throw new Error("INVALID_REFERENCE_INPUT: Provide only one of imageUrl or imageBase64.");
    }

    if (hasUrl) {
      return fetchReferenceImageUrl({
        uploadsDirAbs: this.config.uploadsDirAbs,
        url: input.imageUrl!.trim(),
        maxBytes: this.config.FLOW_MAX_REFERENCE_BYTES,
        allowPrivateUrls: this.config.FLOW_ALLOW_PRIVATE_REFERENCE_URLS,
        filenameHint: input.filename,
      });
    }

    return saveReferenceImageBase64({
      uploadsDirAbs: this.config.uploadsDirAbs,
      imageBase64: input.imageBase64!,
      maxBytes: this.config.FLOW_MAX_REFERENCE_BYTES,
      filenameHint: input.filename,
    });
  }

  public async getStatus() {
    const doctor = await this.cdp.runDoctor(false);
    if (!doctor.cdpReachable) {
      return {
        ok: false,
        cdpReachable: false,
        signedIn: false,
        message: `Chrome CDP is not responding at ${this.config.FLOW_CDP_URL}. Start scripts/start-chrome-cdp.sh or the chrome-flow container.`,
        queue: this.queue.getQueueMetrics(),
      };
    }

    const { page } = await this.cdp.ensureWorkerPage();
    if (!page.url().startsWith(this.config.FLOW_BASE_URL)) {
      await page.goto(this.config.FLOW_BASE_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
    await this.delay(600);

    const uiState = await page.evaluate(() => {
      const currentUrl = window.location.href;
      const isAuthWall =
        currentUrl.includes("accounts.google.com") ||
        Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"]'));
      const bodyText = document.body?.innerText ?? "";
      const emailMatch = bodyText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      const creditMatch = bodyText.match(/([\d,]+)\s*(?:AI\s*)?credits?/i);
      return {
        currentUrl,
        signedIn: !isAuthWall,
        detectedEmail: emailMatch ? emailMatch[0] : null,
        detectedCreditsBalance: creditMatch ? Number(creditMatch[1].replace(/,/g, "")) : null,
        pageTitle: document.title,
      };
    });

    if (
      this.config.FLOW_EXPECTED_EMAIL &&
      uiState.detectedEmail &&
      uiState.detectedEmail.toLowerCase() !== this.config.FLOW_EXPECTED_EMAIL.toLowerCase()
    ) {
      return {
        ok: false,
        cdpReachable: true,
        ...uiState,
        accountMismatch: true,
        message: `Active Google account (${uiState.detectedEmail}) does not match FLOW_EXPECTED_EMAIL (${this.config.FLOW_EXPECTED_EMAIL}).`,
        queue: this.queue.getQueueMetrics(),
      };
    }

    return {
      ok: uiState.signedIn,
      cdpReachable: true,
      browserVersion: doctor.browserVersion,
      ...uiState,
      queue: this.queue.getQueueMetrics(),
    };
  }

  public async listModels() {
    const map = this.getSelectors();
    const { page } = await this.cdp.ensureWorkerPage();

    const liveTrpcModels = await page
      .evaluate(async (endpoint) => {
        try {
          const res = await fetch(endpoint, {
            method: "GET",
            credentials: "include",
            headers: { Accept: "application/json" },
          });
          if (!res.ok) return null;
          return await res.json();
        } catch {
          return null;
        }
      }, map.urls.trpcVideoModels)
      .catch(() => null);

    return {
      source: liveTrpcModels ? "live_in_tab_trpc" : "configured_catalog",
      configuredModels: map.models,
      liveVideoModelConfig: liveTrpcModels,
    };
  }

  public async listHistory(limit = 20) {
    const map = this.getSelectors();
    const { page } = await this.cdp.ensureWorkerPage();

    const trpcData = await page
      .evaluate(async (endpoint) => {
        try {
          const res = await fetch(endpoint, {
            method: "GET",
            credentials: "include",
            headers: { Accept: "application/json" },
          });
          if (!res.ok) return null;
          return await res.json();
        } catch {
          return null;
        }
      }, map.urls.trpcUserHistory)
      .catch(() => null);

    const domTiles = await this.collectDomTiles(page, map, limit);
    const recentServerJobs = this.queue
      .listRecentJobs(limit)
      .map((job) => this.refreshJobRecord(job));

    return {
      recentServerJobs,
      domTilesCount: domTiles.length,
      domTiles,
      rawHistoryAvailable: Boolean(trpcData),
    };
  }

  public async createProject(projectName: string) {
    const map = this.getSelectors();
    return this.queue.enqueueExclusive(`create_project_${Date.now()}`, async () => {
      const { page } = await this.cdp.ensureWorkerPage();
      if (!page.url().startsWith(this.config.FLOW_BASE_URL)) {
        await page.goto(this.config.FLOW_BASE_URL, { waitUntil: "domcontentloaded" });
      }
      await this.delay();

      const clicked = await this.clickButtonByPattern(page, map.selectors.newProjectButtonPattern);
      if (clicked) {
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
        await this.delay(1500);
      }

      return {
        ok: clicked,
        projectName,
        projectUrl: page.url(),
        note: clicked
          ? "Opened a new Google Flow project workspace."
          : "New Project button not found; run flow_discover_ui to inspect live DOM selectors and update config/selectors.map.json.",
      };
    });
  }

  public async generateMedia(input: GenerateMediaInput, onProgress?: ProgressCallback) {
    const map = this.getSelectors();

    if (input.resumeJobId) {
      const existing = this.queue.getJob(input.resumeJobId);
      if (!existing) {
        throw new Error(`JOB_NOT_FOUND: Job ID ${input.resumeJobId} was not found on disk.`);
      }

      if (
        existing.status === "completed" &&
        existing.outputs.some(
          (o) =>
            isSafeMediaFilename(o.filename) &&
            fs.existsSync(path.join(this.config.outputDirAbs, o.filename)),
        )
      ) {
        return {
          ok: true,
          dryRun: false,
          resumed: true,
          alreadyCompleted: true,
          job: this.refreshJobRecord(existing),
        };
      }

      return this.queue.enqueueExclusive(existing.jobId, async () => {
        existing.status = "running";
        delete existing.error;
        this.queue.saveJob(existing);

        try {
          const { page } = await this.cdp.ensureWorkerPage();
          await onProgress?.(
            `[${existing.jobId}] Resuming polling on project ${existing.projectUrl}...`,
          );
          if (existing.projectUrl && page.url() !== existing.projectUrl) {
            await page.goto(existing.projectUrl, {
              waitUntil: "domcontentloaded",
              timeout: 30_000,
            });
            await this.delay(1200);
          }

          const completedJob = await this.pollAndDownloadOutputs(
            page,
            map,
            existing,
            input.count ?? existing.count ?? 1,
            onProgress,
          );
          this.queue.recordJobCreditSpendOnce(completedJob);
          return {
            ok: true,
            dryRun: false,
            resumed: true,
            alreadyCompleted: false,
            job: completedJob,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const screenshot = await this.cdp.captureFailureScreenshot(existing.jobId);
          existing.status = "failed";
          existing.error = screenshot ? `${message} (screenshot: ${screenshot})` : message;
          this.queue.saveJob(existing);
          throw err;
        }
      });
    }

    const resolvedReferencePaths: string[] = [];
    if (input.referenceImagePaths && input.referenceImagePaths.length > 0) {
      for (const refPath of input.referenceImagePaths) {
        resolvedReferencePaths.push(
          validateLocalReferencePath(refPath, this.config.FLOW_MAX_REFERENCE_BYTES),
        );
      }
    }
    if (input.referenceImageUrls && input.referenceImageUrls.length > 0) {
      for (const refUrl of input.referenceImageUrls) {
        const saved = await fetchReferenceImageUrl({
          uploadsDirAbs: this.config.uploadsDirAbs,
          url: refUrl,
          maxBytes: this.config.FLOW_MAX_REFERENCE_BYTES,
          allowPrivateUrls: this.config.FLOW_ALLOW_PRIVATE_REFERENCE_URLS,
        });
        resolvedReferencePaths.push(saved.localPath);
      }
    }

    const defaultModel = input.kind === "image" ? "Nano Banana 2" : "Veo 3.1 Fast";
    const chosenModel = input.model ?? defaultModel;
    const chosenRatio = input.aspectRatio ?? "16:9";
    const expectedCount = input.count ?? 1;
    const targetUrl = input.projectUrl ?? this.config.FLOW_BASE_URL;

    const job = this.queue.createJobRecord({
      kind: input.kind,
      prompt: input.prompt,
      model: chosenModel,
      aspectRatio: chosenRatio,
      projectUrl: targetUrl,
      count: expectedCount,
    });

    return this.queue.enqueueExclusive(job.jobId, async () => {
      job.status = "running";
      this.queue.saveJob(job);

      try {
        const { page } = await this.cdp.ensureWorkerPage();
        await onProgress?.(`[${job.jobId}] Opening Google Flow workspace: ${targetUrl}`);
        if (page.url() !== targetUrl) {
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await this.delay(1200);
        }

        if (page.url().includes("accounts.google.com")) {
          throw new Error(
            "AUTH_REQUIRED: Chrome session is not signed into Google. Open the KasmVNC GUI or local Chrome window to sign in once.",
          );
        }

        await onProgress?.(
          `[${job.jobId}] Configuring kind=${input.kind}, model=${chosenModel}, aspectRatio=${chosenRatio}, count=${expectedCount}...`,
        );
        await this.configureComposerSettings(
          page,
          map,
          input.kind,
          chosenModel,
          chosenRatio,
          expectedCount,
        );

        for (const absRef of resolvedReferencePaths) {
          await onProgress?.(`[${job.jobId}] Attaching reference image: ${path.basename(absRef)}`);
          await this.attachReferenceFile(page, map, absRef);
        }

        const composer = page.locator(map.selectors.composerTextbox).last();
        await composer.waitFor({ state: "visible", timeout: 15_000 });
        await composer.click();
        await composer.fill(input.prompt);
        await this.delay(500);

        const quotedCredits = await this.extractCreditQuote(page, map, input.kind, chosenModel);
        job.quotedCredits = quotedCredits;
        this.queue.saveJob(job);

        this.queue.assertCreditBudget(quotedCredits, input.maxCredits);

        if (input.dryRun) {
          job.status = "dry_run";
          this.queue.saveJob(job);
          return {
            ok: true,
            dryRun: true,
            jobId: job.jobId,
            quotedCredits,
            model: chosenModel,
            aspectRatio: chosenRatio,
            count: expectedCount,
            message:
              "Dry run complete: prompt and parameters staged without clicking Generate.",
          };
        }

        const tileSelector = input.kind === "video" ? map.selectors.videoTile : map.selectors.imageTile;
        const baselineUrls = await this.extractTileMediaUrls(page, tileSelector, false);
        job.baselineMediaUrls = baselineUrls;
        job.baselineTileCount = baselineUrls.length;
        this.queue.saveJob(job);

        await onProgress?.(
          `[${job.jobId}] Triggering ${input.kind} generation (${quotedCredits} credits)...`,
        );
        const triggered = await this.clickButtonByPattern(page, map.selectors.sendButtonIconPattern);
        if (!triggered) {
          await composer.press("Enter");
        }
        this.queue.recordJobCreditSpendOnce(job);
        await this.delay(1500);

        const completedJob = await this.pollAndDownloadOutputs(
          page,
          map,
          job,
          expectedCount,
          onProgress,
        );

        return {
          ok: true,
          dryRun: false,
          job: completedJob,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const screenshot = await this.cdp.captureFailureScreenshot(job.jobId);
        job.status = "failed";
        job.error = screenshot ? `${message} (screenshot: ${screenshot})` : message;
        this.queue.saveJob(job);
        throw err;
      }
    });
  }

  public async exportSceneMp4(params: {
    clipFilenames: string[];
    outputBasename?: string;
    fps?: number;
    resolution?: SceneResolution;
  }) {
    if (params.clipFilenames.length === 0) {
      throw new Error("EMPTY_SCENE: At least one MP4 clip is required.");
    }

    const resolvedClips = params.clipFilenames.map((name) => {
      if (!isSafeMediaFilename(name)) {
        throw new Error(`INVALID_CLIP_FILENAME: Unsafe clip filename "${name}".`);
      }
      const abs = path.join(this.config.outputDirAbs, name);
      if (!fs.existsSync(abs)) {
        throw new Error(`CLIP_NOT_FOUND: Clip file ${name} was not found in output directory.`);
      }
      return abs;
    });

    const job = this.queue.createJobRecord({
      kind: "scene_export",
      prompt: `Scene merge (${resolvedClips.length} clips)`,
      model: "ffmpeg-filter-concat",
      aspectRatio: params.resolution ?? "auto",
      projectUrl: this.config.FLOW_BASE_URL,
    });
    job.status = "running";
    this.queue.saveJob(job);

    const outName = `${(params.outputBasename ?? `scene_${job.jobId}`).replace(/[^a-zA-Z0-9_-]/g, "_")}.mp4`;
    const outAbs = path.join(this.config.outputDirAbs, outName);

    try {
      const probes = await Promise.all(resolvedClips.map((clipPath) => this.probeClip(clipPath)));
      const resDims = parseResolutionOption(params.resolution);
      const ffmpegArgs = buildFfmpegSceneArgs(probes, outAbs, {
        fps: params.fps ?? 24,
        ...resDims,
      });

      await execFileAsync("ffmpeg", ffmpegArgs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const wrapped =
        code === "ENOENT"
          ? new Error("FFMPEG_NOT_FOUND: ffmpeg is not installed or not available in PATH.")
          : err;
      job.status = "failed";
      job.error = wrapped instanceof Error ? wrapped.message : String(wrapped);
      this.queue.saveJob(job);
      throw wrapped;
    }

    const stat = fs.statSync(outAbs);
    const signed = this.signer.signFilename(outName);
    job.status = "completed";
    job.outputs = [
      {
        filename: outName,
        localPath: outAbs,
        downloadUrl: signed.url,
        expiresAt: signed.expiresAt,
        bytes: stat.size,
      },
    ];
    this.queue.saveJob(job);

    return {
      ok: true,
      jobId: job.jobId,
      output: job.outputs[0],
    };
  }

  public async discoverUi() {
    const { page } = await this.cdp.ensureWorkerPage();
    return page.evaluate(() => {
      const elements = Array.from(
        document.querySelectorAll(
          "button, [role='button'], [role='menuitem'], [role='textbox'], textarea, flow-video-tile, flow-image-tile",
        ),
      );
      return {
        currentUrl: window.location.href,
        title: document.title,
        interactiveElements: elements.slice(0, 80).map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role"),
            ariaLabel: el.getAttribute("aria-label"),
            text: (el as HTMLElement).innerText?.trim().slice(0, 80) ?? "",
            bounds: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              w: Math.round(rect.width),
              h: Math.round(rect.height),
            },
          };
        }),
      };
    });
  }

  private async probeClip(clipPath: string): Promise<ClipProbeInfo> {
    try {
      const { stdout } = await execFileAsync("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,width,height:format=duration",
        "-of",
        "json",
        clipPath,
      ]);
      const parsed = JSON.parse(stdout) as {
        streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
        format?: { duration?: string };
      };
      const streams = parsed.streams ?? [];
      const videoStream = streams.find((s) => s.codec_type === "video");
      const hasAudio = streams.some((s) => s.codec_type === "audio");
      const parsedDur = parsed.format?.duration ? Number.parseFloat(parsed.format.duration) : undefined;
      return {
        path: clipPath,
        width: videoStream?.width,
        height: videoStream?.height,
        durationSec: parsedDur && Number.isFinite(parsedDur) ? parsedDur : undefined,
        hasAudio,
      };
    } catch {
      return { path: clipPath, hasAudio: false };
    }
  }

  private async configureComposerSettings(
    page: Page,
    map: SelectorMap,
    kind: "image" | "video",
    modelLabel: string,
    aspectRatio: string,
    count = 1,
  ): Promise<void> {
    const modePattern =
      kind === "image"
        ? (map.selectors.imageModePattern ?? "Image|Create image|Nano Banana|Imagen")
        : (map.selectors.videoModePattern ?? "Video|Text to Video|Frames to Video|Veo|Omni");
    await this.clickButtonByPattern(page, modePattern).catch(() => false);
    await this.delay(250);

    const opened = await this.clickButtonByPattern(page, map.selectors.settingsButtonIconPattern);
    if (!opened) return;
    await this.delay(500);

    await this.clickElementContainingText(page, modelLabel);
    await this.delay(300);
    await this.clickElementContainingText(page, aspectRatio);
    await this.delay(300);

    if (count > 1) {
      if (map.selectors.outputCountPattern) {
        await this.clickElementContainingText(page, map.selectors.outputCountPattern).catch(
          () => false,
        );
      }
      await this.clickElementContainingText(page, `${count}x`).catch(() => false);
      await this.delay(200);
    }

    await page.keyboard?.press?.("Escape")?.catch(() => undefined);
    await this.delay(300);
  }

  private async attachReferenceFile(
    page: Page,
    map: SelectorMap,
    absFilePath: string,
  ): Promise<void> {
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 10_000 }).catch(() => null),
      this.clickButtonByPattern(page, map.selectors.attachButtonIconPattern),
    ]);

    if (fileChooser) {
      await fileChooser.setFiles(absFilePath);
      await this.delay(1500);
      return;
    }

    const fileInput = page.locator("input[type='file']").first();
    if ((await fileInput.count()) > 0) {
      await fileInput.setInputFiles(absFilePath);
      await this.delay(1500);
    }
  }

  private async extractCreditQuote(
    page: Page,
    map: SelectorMap,
    kind: "image" | "video",
    modelLabel: string,
  ): Promise<number> {
    const liveQuote = await page.evaluate((patternStr) => {
      const regex = new RegExp(patternStr, "i");
      const text = document.body?.innerText ?? "";
      const specific = text.match(/use\s+(\d+)\s*credits?/i) ?? text.match(regex);
      return specific ? Number.parseInt(specific[1], 10) : null;
    }, map.selectors.creditQuotePattern);

    if (liveQuote !== null && Number.isFinite(liveQuote)) {
      return liveQuote;
    }

    const catalog = kind === "video" ? map.models.video : map.models.image;
    const matched = catalog.find(
      (m) =>
        m.label.toLowerCase() === modelLabel.toLowerCase() ||
        m.id.toLowerCase() === modelLabel.toLowerCase(),
    );
    return matched ? matched.estimatedCredits : kind === "video" ? 20 : 2;
  }

  private async pollAndDownloadOutputs(
    page: Page,
    map: SelectorMap,
    job: FlowJobRecord,
    expectedNewCount: number,
    onProgress?: ProgressCallback,
  ): Promise<FlowJobRecord> {
    const selector = job.kind === "video" ? map.selectors.videoTile : map.selectors.imageTile;
    const deadline = Date.now() + this.config.FLOW_JOB_TIMEOUT_MS;
    const baselineSet = new Set(job.baselineMediaUrls ?? []);
    let newMediaUrls: string[] = [];

    while (Date.now() < deadline) {
      const urls = await this.extractTileMediaUrls(page, selector, job.kind === "video");
      const newUrls =
        job.baselineMediaUrls !== undefined
          ? urls.filter((u) => !baselineSet.has(u))
          : urls.slice(0, Math.max(0, urls.length - job.baselineTileCount));

      if (newUrls.length >= expectedNewCount && newUrls.length > 0) {
        newMediaUrls = newUrls.slice(0, expectedNewCount);
        break;
      }

      await onProgress?.(
        `[${job.jobId}] Waiting for ${job.kind} render (new tiles: ${newUrls.length}/${expectedNewCount}, total visible: ${urls.length})...`,
      );
      await this.delay(this.config.FLOW_POLL_INTERVAL_MS);
    }

    if (newMediaUrls.length === 0) {
      throw new Error(
        `GENERATION_TIMEOUT: No new media detected after ${Math.round(this.config.FLOW_JOB_TIMEOUT_MS / 1000)}s. Call again with resumeJobId="${job.jobId}" to poll without spending additional credits.`,
      );
    }

    const outputs: FlowJobRecord["outputs"] = [];
    const ext = job.kind === "video" ? "mp4" : "png";

    for (const mediaUrl of newMediaUrls) {
      const response = await page.context().request.get(mediaUrl, { timeout: 60_000 });
      if (!response.ok()) {
        throw new Error(
          `MEDIA_DOWNLOAD_FAILED: HTTP ${response.status()} while downloading generated Flow media.`,
        );
      }
      const buffer = await response.body();
      const digest = shortBufferDigest(buffer);
      const filename = `flow_${digest}_${job.jobId}.${ext}`;
      const localPath = path.join(this.config.outputDirAbs, filename);
      fs.writeFileSync(localPath, buffer);

      const signed = this.signer.signFilename(filename);
      outputs.push({
        filename,
        localPath,
        downloadUrl: signed.url,
        expiresAt: signed.expiresAt,
        bytes: buffer.byteLength,
      });
    }

    job.status = "completed";
    job.outputs = outputs;
    this.queue.saveJob(job);
    return job;
  }

  private async extractTileMediaUrls(
    page: Page,
    tileSelector: string,
    hoverForVideoSrc: boolean,
  ): Promise<string[]> {
    const locator = page.locator(tileSelector);
    const count = await locator.count();
    if (hoverForVideoSrc && count > 0) {
      const limit = Math.min(count, 4);
      for (let i = 0; i < limit; i++) {
        await locator.nth(i).hover({ timeout: 1500 }).catch(() => undefined);
        await this.delay(250);
      }
    }

    return page.evaluate((sel) => {
      const nodes = Array.from(document.querySelectorAll(sel));
      const seen = new Set<string>();
      const urls: string[] = [];
      for (const node of nodes) {
        const video =
          node.tagName.toLowerCase() === "video"
            ? (node as HTMLVideoElement)
            : node.querySelector("video");
        const img =
          node.tagName.toLowerCase() === "img"
            ? (node as HTMLImageElement)
            : node.querySelector("img");
        const rawCandidate =
          video?.currentSrc ||
          video?.getAttribute("src") ||
          node.getAttribute("data-src") ||
          img?.currentSrc ||
          img?.getAttribute("src");
        if (!rawCandidate) continue;
        try {
          const resolved = new URL(rawCandidate, window.location.origin).href;
          if (resolved.startsWith("http") && !seen.has(resolved)) {
            seen.add(resolved);
            urls.push(resolved);
          }
        } catch {
          // Ignore malformed candidate URLs
        }
      }
      return urls;
    }, tileSelector);
  }

  private async collectDomTiles(page: Page, map: SelectorMap, limit: number) {
    return page.evaluate(
      ({ videoSel, imageSel, max }) => {
        const collect = (sel: string, type: "video" | "image") => {
          const seen = new Set<string>();
          const out: Array<{ type: "video" | "image"; mediaId: string | null; src: string | null }> =
            [];
          for (const el of Array.from(document.querySelectorAll(sel))) {
            const rawSrc =
              el.querySelector("video")?.getAttribute("src") ??
              el.querySelector("img")?.getAttribute("src") ??
              el.getAttribute("src");
            const dedupeKey = rawSrc ?? el.getAttribute("data-media-id") ?? "";
            if (dedupeKey && seen.has(dedupeKey)) continue;
            if (dedupeKey) seen.add(dedupeKey);
            out.push({
              type,
              mediaId: el.getAttribute("data-media-id"),
              src: rawSrc,
            });
            if (out.length >= max) break;
          }
          return out;
        };
        return [...collect(videoSel, "video"), ...collect(imageSel, "image")].slice(0, max);
      },
      { videoSel: map.selectors.videoTile, imageSel: map.selectors.imageTile, max: limit },
    );
  }

  private async clickButtonByPattern(page: Page, patternStr: string): Promise<boolean> {
    return page.evaluate((pat) => {
      const regex = new RegExp(pat, "i");
      const candidates = Array.from(
        document.querySelectorAll("button, [role='button']"),
      ) as HTMLElement[];
      const target = candidates.find((el) => {
        const text = `${el.innerText ?? ""} ${el.getAttribute("aria-label") ?? ""}`;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && regex.test(text);
      });
      if (target) {
        target.click();
        return true;
      }
      return false;
    }, patternStr);
  }

  private async clickElementContainingText(page: Page, label: string): Promise<boolean> {
    return page.evaluate((needle) => {
      const lower = needle.toLowerCase();
      const candidates = Array.from(
        document.querySelectorAll("[role='menuitem'], [role='option'], button, [role='radio']"),
      ) as HTMLElement[];
      const target = candidates.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && (el.innerText ?? "").toLowerCase().includes(lower);
      });
      if (target) {
        target.click();
        return true;
      }
      return false;
    }, label);
  }
}
