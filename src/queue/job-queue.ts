import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isSafeMediaFilename } from "../utils/media-signer.js";

export type JobKind = "image" | "video" | "scene_export";
export type JobStatus = "queued" | "running" | "completed" | "failed" | "dry_run";

export interface FlowJobRecord {
  jobId: string;
  kind: JobKind;
  status: JobStatus;
  prompt: string;
  model: string;
  aspectRatio: string;
  projectUrl: string;
  count?: number;
  quotedCredits: number | null;
  creditsRecorded?: boolean;
  baselineTileCount: number;
  baselineMediaUrls?: string[];
  outputs: Array<{
    filename: string;
    localPath: string;
    downloadUrl: string;
    expiresAt: string;
    bytes: number;
  }>;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

interface DailyCreditState {
  date: string;
  spentCredits: number;
  jobsCount: number;
}

export class FlowJobQueue {
  private activePromise: Promise<unknown> = Promise.resolve();
  private pendingCount = 0;
  private activeJobId: string | null = null;

  constructor(
    private readonly stateDirAbs: string,
    private readonly defaultMaxCreditsPerCall: number,
    private readonly dailyCreditCap: number,
  ) {}

  public createJobRecord(params: {
    kind: JobKind;
    prompt: string;
    model: string;
    aspectRatio: string;
    projectUrl: string;
    count?: number;
  }): FlowJobRecord {
    const now = new Date().toISOString();
    const record: FlowJobRecord = {
      jobId: `job_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      kind: params.kind,
      status: "queued",
      prompt: params.prompt,
      model: params.model,
      aspectRatio: params.aspectRatio,
      projectUrl: params.projectUrl,
      count: params.count ?? 1,
      quotedCredits: null,
      creditsRecorded: false,
      baselineTileCount: 0,
      outputs: [],
      createdAt: now,
      updatedAt: now,
    };
    this.saveJob(record);
    return record;
  }

  public saveJob(record: FlowJobRecord): void {
    record.updatedAt = new Date().toISOString();
    const file = path.join(this.stateDirAbs, "jobs", `${record.jobId}.json`);
    this.writeJsonAtomic(file, record);
  }

  public getJob(jobId: string): FlowJobRecord | null {
    if (!isSafeMediaFilename(jobId)) return null;
    const file = path.join(this.stateDirAbs, "jobs", `${jobId}.json`);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8")) as FlowJobRecord;
    } catch (err) {
      console.error(`[google-flow-mcp] Failed to parse job state ${file}:`, err);
      return null;
    }
  }

  public listRecentJobs(limit = 15): FlowJobRecord[] {
    const jobsDir = path.join(this.stateDirAbs, "jobs");
    if (!fs.existsSync(jobsDir)) return [];
    const files = fs
      .readdirSync(jobsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => path.join(jobsDir, f));

    const records: FlowJobRecord[] = [];
    for (const file of files) {
      try {
        records.push(JSON.parse(fs.readFileSync(file, "utf-8")) as FlowJobRecord);
      } catch (err) {
        console.error(`[google-flow-mcp] Skipping corrupted job state file ${file}:`, err);
      }
    }

    return records
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  public getQueueMetrics(): {
    activeJobId: string | null;
    pendingCount: number;
    todaySpentCredits: number;
    dailyCreditCap: number;
  } {
    const ledger = this.readDailyLedger();
    return {
      activeJobId: this.activeJobId,
      pendingCount: this.pendingCount,
      todaySpentCredits: ledger.spentCredits,
      dailyCreditCap: this.dailyCreditCap,
    };
  }

  public assertCreditBudget(quotedCredits: number, maxCreditsOverride?: number): void {
    const perCallLimit = maxCreditsOverride ?? this.defaultMaxCreditsPerCall;
    if (quotedCredits > perCallLimit) {
      throw new Error(
        `CREDIT_CAP_EXCEEDED: Estimated Flow credits (${quotedCredits}) exceed the per-call limit (${perCallLimit}). Increase maxCredits explicitly if intended.`,
      );
    }
    const ledger = this.readDailyLedger();
    if (this.dailyCreditCap > 0 && ledger.spentCredits + quotedCredits > this.dailyCreditCap) {
      throw new Error(
        `DAILY_CREDIT_CAP_EXCEEDED: Daily total (${ledger.spentCredits} + ${quotedCredits}) would exceed the daily cap (${this.dailyCreditCap}).`,
      );
    }
  }

  public recordCreditSpend(credits: number): void {
    if (credits <= 0) return;
    const ledger = this.readDailyLedger();
    ledger.spentCredits += credits;
    ledger.jobsCount += 1;
    const file = this.getDailyLedgerPath(ledger.date);
    this.writeJsonAtomic(file, ledger);
  }

  public recordJobCreditSpendOnce(job: FlowJobRecord): boolean {
    if (job.creditsRecorded || job.quotedCredits === null || job.quotedCredits <= 0) {
      return false;
    }
    this.recordCreditSpend(job.quotedCredits);
    job.creditsRecorded = true;
    this.saveJob(job);
    return true;
  }

  public async enqueueExclusive<T>(jobId: string, task: () => Promise<T>): Promise<T> {
    this.pendingCount += 1;
    const run = async (): Promise<T> => {
      this.pendingCount -= 1;
      this.activeJobId = jobId;
      try {
        return await task();
      } finally {
        this.activeJobId = null;
      }
    };

    const next = this.activePromise.then(run, run);
    this.activePromise = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private writeJsonAtomic(targetPath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tmpPath, targetPath);
  }

  private getDailyLedgerPath(dateStr: string): string {
    return path.join(this.stateDirAbs, `credits-${dateStr}.json`);
  }

  private readDailyLedger(): DailyCreditState {
    const today = new Date().toISOString().slice(0, 10);
    const file = this.getDailyLedgerPath(today);
    if (!fs.existsSync(file)) {
      return { date: today, spentCredits: 0, jobsCount: 0 };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<DailyCreditState>;
      return {
        date: typeof parsed.date === "string" ? parsed.date : today,
        spentCredits: typeof parsed.spentCredits === "number" ? parsed.spentCredits : 0,
        jobsCount: typeof parsed.jobsCount === "number" ? parsed.jobsCount : 0,
      };
    } catch (err) {
      console.error(`[google-flow-mcp] Failed to parse credit ledger ${file}:`, err);
      return { date: today, spentCredits: 0, jobsCount: 0 };
    }
  }
}
