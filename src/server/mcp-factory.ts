import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CdpSessionManager } from "../browser/cdp-manager.js";
import type { GoogleFlowController } from "../flow/controller.js";
import type { FlowJobQueue } from "../queue/job-queue.js";

function okEnvelope(data: Record<string, unknown>) {
  const payload = { ok: true, ...data };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function errEnvelope(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const codeMatch = message.match(/^([A-Z_]+):/);
  const payload = {
    ok: false,
    code: codeMatch ? codeMatch[1] : "FLOW_EXECUTION_ERROR",
    message,
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

export function buildFlowMcpServer(deps: {
  cdp: CdpSessionManager;
  flow: GoogleFlowController;
  queue: FlowJobQueue;
}): McpServer {
  const server = new McpServer(
    {
      name: "google-flow-mcp-http",
      version: "1.1.0",
    },
    {
      capabilities: {
        logging: {},
      },
    },
  );

  const emitProgress = async (msg: string) => {
    try {
      await server.server.sendLoggingMessage({
        level: "info",
        logger: "google-flow-mcp",
        data: msg,
      });
    } catch {
      // Ignore if client did not subscribe to SSE GET /mcp stream
    }
  };

  server.registerTool(
    "flow_status",
    {
      title: "Google Flow Session & Credit Status",
      description:
        "Check Chrome CDP connectivity, Google sign-in status on flow.google.com, detected credit balance, and current job queue metrics.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      try {
        return okEnvelope(await deps.flow.getStatus());
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_doctor",
    {
      title: "CDP Health Check & Hung Tab Cleanup",
      description:
        "Inspect Chrome tab targets on the CDP endpoint and optionally close crashed/hung tabs ('Aw, Snap!') to prevent session stalls.",
      inputSchema: {
        closeHungTabs: z
          .boolean()
          .optional()
          .default(false)
          .describe("Automatically close Chrome tabs in crashed state ('Aw, Snap!')."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ closeHungTabs }) => {
      try {
        const report = await deps.cdp.runDoctor(closeHungTabs);
        return okEnvelope({ doctor: report });
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_list_models",
    {
      title: "List Google Flow Image & Video Models",
      description:
        "List supported Google Flow models (Veo 3.1 Quality/Fast/Lite, Omni Flash, Nano Banana Pro/2, Imagen 4) along with estimated credit costs and live in-tab tRPC configs.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      try {
        return okEnvelope(await deps.flow.listModels());
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_list_history",
    {
      title: "List Recent Jobs & Flow Media Tiles",
      description:
        "List recent generation jobs on the server with freshly signed download URLs alongside media tiles visible on the active Flow canvas.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(15)
          .describe("Maximum number of recent jobs and DOM tiles to return."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit }) => {
      try {
        return okEnvelope(await deps.flow.listHistory(limit));
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_create_project",
    {
      title: "Create New Google Flow Project",
      description: "Open and create a new project workspace in Google Flow.",
      inputSchema: {
        projectName: z.string().min(1).describe("Reference label for the new Flow project."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ projectName }) => {
      try {
        return okEnvelope(await deps.flow.createProject(projectName));
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_upload_reference",
    {
      title: "Upload or Fetch Reference Image for Remote Agents",
      description:
        "Stage a reference image (via HTTPS URL or base64 payload) onto the MCP host filesystem for use in referenceImagePaths.",
      inputSchema: {
        imageUrl: z
          .string()
          .url()
          .optional()
          .describe("Remote HTTPS image URL to fetch and validate on the server."),
        imageBase64: z
          .string()
          .min(16)
          .optional()
          .describe("Base64-encoded image string (or data:image/...;base64,... URL)."),
        filename: z
          .string()
          .optional()
          .describe("Optional original filename hint for logging."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const saved = await deps.flow.uploadReferenceImage(args);
        return okEnvelope({ ...saved });
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_generate_image",
    {
      title: "Generate Image in Google Flow",
      description:
        "Generate images using Nano Banana 2, Nano Banana Pro, or Imagen 4 via Google Flow Chrome session and return HMAC-signed HTTPS download URLs.",
      inputSchema: {
        prompt: z.string().min(3).describe("Visual description of the image to generate."),
        model: z
          .enum(["Nano Banana 2", "Nano Banana Pro", "Imagen 4"])
          .optional()
          .default("Nano Banana 2")
          .describe("Google Flow image model to select."),
        aspectRatio: z
          .enum(["16:9", "9:16", "1:1", "4:3", "3:4"])
          .optional()
          .default("16:9")
          .describe("Target aspect ratio."),
        count: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .default(1)
          .describe("Number of output variations to generate and download (1-4)."),
        projectUrl: z
          .string()
          .url()
          .optional()
          .describe("Specific Google Flow project URL if targeting an existing workspace."),
        referenceImagePaths: z
          .array(z.string())
          .optional()
          .describe("Local reference image paths on the MCP server host (e.g., from flow_upload_reference or exports)."),
        referenceImageUrls: z
          .array(z.string().url())
          .max(4)
          .optional()
          .describe("Remote HTTPS reference image URLs to fetch, validate, and attach before generation."),
        dryRun: z
          .boolean()
          .optional()
          .default(false)
          .describe("If true, stage prompt and check credit quote without clicking Generate."),
        maxCredits: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Override per-call credit budget cap."),
        resumeJobId: z
          .string()
          .optional()
          .describe("Existing jobId to resume polling/downloading without spending additional credits."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return okEnvelope(await deps.flow.generateMedia({ kind: "image", ...args }, emitProgress));
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_generate_video",
    {
      title: "Generate Video in Google Flow (Veo 3.1 / Omni Flash)",
      description:
        "Generate AI video clips (Veo 3.1 Lite/Fast/Quality or Omni Flash) in Google Flow with credit guardrails and return HMAC-signed HTTPS MP4 download URLs.",
      inputSchema: {
        prompt: z
          .string()
          .min(3)
          .describe("Detailed scene prompt covering subject, action, lighting, camera motion, and audio."),
        model: z
          .enum(["Omni Flash", "Veo 3.1 Lite", "Veo 3.1 Fast", "Veo 3.1 Quality"])
          .optional()
          .default("Veo 3.1 Fast")
          .describe("Google Flow video model to select."),
        aspectRatio: z
          .enum(["16:9", "9:16", "1:1"])
          .optional()
          .default("16:9")
          .describe("Target video aspect ratio."),
        count: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .default(1)
          .describe("Number of video clips expected from this generation (1-4)."),
        projectUrl: z
          .string()
          .url()
          .optional()
          .describe("Specific Google Flow project URL if targeting an existing workspace."),
        referenceImagePaths: z
          .array(z.string())
          .optional()
          .describe("Local reference image paths on the MCP server host for image-to-video."),
        referenceImageUrls: z
          .array(z.string().url())
          .max(4)
          .optional()
          .describe("Remote HTTPS reference image URLs to fetch, validate, and attach before generation."),
        dryRun: z
          .boolean()
          .optional()
          .default(false)
          .describe("If true, stage prompt and check credit quote without clicking Generate."),
        maxCredits: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Override per-call credit budget cap."),
        resumeJobId: z
          .string()
          .optional()
          .describe("Existing jobId to resume polling/downloading without spending additional credits."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return okEnvelope(await deps.flow.generateMedia({ kind: "video", ...args }, emitProgress));
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_job_status",
    {
      title: "Get Job Status & Signed Download Links",
      description:
        "Retrieve detailed status for a jobId and automatically refresh its expiring signed download URLs.",
      inputSchema: {
        jobId: z.string().min(4).describe("Job identifier returned by generation or export tools."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ jobId }) => {
      try {
        return okEnvelope(deps.flow.getJobStatus(jobId));
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_export_scene",
    {
      title: "Merge & Export Multi-Shot Scene to MP4",
      description:
        "Normalize and concatenate multiple downloaded MP4 clips into a unified H.264/AAC MP4 scene via ffmpeg and return a signed download URL.",
      inputSchema: {
        clipFilenames: z
          .array(z.string().min(3))
          .min(1)
          .describe("Ordered list of MP4 filenames stored in the server exports directory."),
        outputBasename: z
          .string()
          .optional()
          .describe("Optional output filename prefix without .mp4 extension."),
        fps: z
          .number()
          .int()
          .min(12)
          .max(60)
          .optional()
          .default(24)
          .describe("Target constant frame rate for the exported scene (default 24)."),
        resolution: z
          .enum(["auto", "1920x1080", "1280x720", "1080x1920", "1080x1080"])
          .optional()
          .default("auto")
          .describe("Target output resolution; 'auto' infers dimensions from the first clip."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ clipFilenames, outputBasename, fps, resolution }) => {
      try {
        return okEnvelope(
          await deps.flow.exportSceneMp4({ clipFilenames, outputBasename, fps, resolution }),
        );
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  server.registerTool(
    "flow_discover_ui",
    {
      title: "Inspect Live Google Flow DOM Selectors",
      description:
        "Scan buttons, menus, textboxes, and custom elements on the active Google Flow page with bounding boxes to debug UI selector changes.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      try {
        return okEnvelope(await deps.flow.discoverUi());
      } catch (err) {
        return errEnvelope(err);
      }
    },
  );

  return server;
}
