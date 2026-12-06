import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export function parseDotEnvContent(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trim();
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eqIndex + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }

    parsed[key] = value;
  }
  return parsed;
}

export function loadDotEnvFile(
  envFilePath?: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  const resolved = path.resolve(envFilePath ?? targetEnv.FLOW_ENV_FILE ?? ".env");
  if (!fs.existsSync(resolved)) return false;
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) return false;

  const entries = parseDotEnvContent(fs.readFileSync(resolved, "utf-8"));
  for (const [key, value] of Object.entries(entries)) {
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
    }
  }
  return true;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

const booleanFromEnv = (defaultValue: "true" | "false") =>
  z
    .string()
    .default(defaultValue)
    .transform((v) => v.trim().toLowerCase() === "true");

const EnvSchema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().positive().default(3100),
  PUBLIC_BASE_URL: z.string().url().default("http://127.0.0.1:3100"),
  FLOW_MCP_AUTH_TOKEN: z.string().default(""),
  FLOW_ALLOW_INSECURE_NO_AUTH: booleanFromEnv("false"),
  FLOW_MEDIA_SIGNING_SECRET: z
    .string()
    .min(16)
    .default("dev-only-change-this-signing-secret-immediately"),
  FLOW_MEDIA_URL_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  FLOW_ALLOWED_HOSTS: z
    .string()
    .default("127.0.0.1,localhost,127.0.0.1:3100,localhost:3100"),
  FLOW_STATELESS_HTTP: booleanFromEnv("false"),
  FLOW_SESSION_TTL_MS: z.coerce.number().int().positive().default(30 * 60 * 1000),
  FLOW_CDP_URL: z.string().url().default("http://127.0.0.1:9222"),
  FLOW_ALLOW_REMOTE_CDP: booleanFromEnv("false"),
  FLOW_BASE_URL: z.string().url().default("https://flow.google.com"),
  FLOW_EXPECTED_EMAIL: z.string().optional().default(""),
  FLOW_MAX_CREDITS_PER_CALL: z.coerce.number().int().nonnegative().default(25),
  FLOW_DAILY_CREDIT_CAP: z.coerce.number().int().nonnegative().default(200),
  FLOW_JOB_TIMEOUT_MS: z.coerce.number().int().positive().default(360_000),
  FLOW_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  FLOW_ACTION_DELAY_MS: z.coerce.number().int().nonnegative().default(750),
  FLOW_OUTPUT_DIR: z.string().default("./exports"),
  FLOW_STATE_DIR: z.string().default("./state"),
  FLOW_SELECTORS_PATH: z.string().default("./config/selectors.map.json"),
  FLOW_MAX_REFERENCE_BYTES: z.coerce.number().int().positive().default(15_728_640),
  FLOW_ALLOW_PRIVATE_REFERENCE_URLS: booleanFromEnv("false"),
});

export type AppConfig = z.infer<typeof EnvSchema> & {
  allowedHostsList: string[];
  outputDirAbs: string;
  stateDirAbs: string;
  uploadsDirAbs: string;
  selectorsPathAbs: string;
};

export interface SelectorMap {
  version: string;
  urls: {
    flowHome: string;
    trpcVideoModels: string;
    trpcUserHistory: string;
    trpcCreateProject: string;
  };
  selectors: {
    composerTextbox: string;
    sendButtonIconPattern: string;
    settingsButtonIconPattern: string;
    newProjectButtonPattern: string;
    attachButtonIconPattern: string;
    imageModePattern?: string;
    videoModePattern?: string;
    outputCountPattern?: string;
    videoTile: string;
    imageTile: string;
    creditQuotePattern: string;
    generatingIndicatorPattern: string;
  };
  models: {
    image: Array<{ id: string; label: string; estimatedCredits: number }>;
    video: Array<{ id: string; label: string; estimatedCredits: number }>;
  };
}

export function loadConfig(
  envOverride?: NodeJS.ProcessEnv,
  options?: { skipDotEnv?: boolean },
): AppConfig {
  if (!envOverride && !options?.skipDotEnv) {
    loadDotEnvFile();
  }

  const parsed = EnvSchema.parse(envOverride ?? process.env);
  const outputDirAbs = path.resolve(parsed.FLOW_OUTPUT_DIR);
  const stateDirAbs = path.resolve(parsed.FLOW_STATE_DIR);
  const uploadsDirAbs = path.join(stateDirAbs, "uploads");
  const selectorsPathAbs = path.resolve(parsed.FLOW_SELECTORS_PATH);

  fs.mkdirSync(outputDirAbs, { recursive: true });
  fs.mkdirSync(path.join(stateDirAbs, "jobs"), { recursive: true });
  fs.mkdirSync(path.join(stateDirAbs, "screenshots"), { recursive: true });
  fs.mkdirSync(uploadsDirAbs, { recursive: true });

  const allowedHostsList = parsed.FLOW_ALLOWED_HOSTS.split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  return {
    ...parsed,
    PUBLIC_BASE_URL: parsed.PUBLIC_BASE_URL.replace(/\/+$/, ""),
    FLOW_BASE_URL: parsed.FLOW_BASE_URL.replace(/\/+$/, ""),
    allowedHostsList,
    outputDirAbs,
    stateDirAbs,
    uploadsDirAbs,
    selectorsPathAbs,
  };
}

export function loadSelectorMap(selectorsPathAbs: string): SelectorMap {
  const raw = fs.readFileSync(selectorsPathAbs, "utf-8");
  return JSON.parse(raw) as SelectorMap;
}
