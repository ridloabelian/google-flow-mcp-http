import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import cors from "cors";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { CdpSessionManager } from "../browser/cdp-manager.js";
import { isLoopbackHost, type AppConfig } from "../config.js";
import type { GoogleFlowController } from "../flow/controller.js";
import type { FlowJobQueue } from "../queue/job-queue.js";
import {
  isSafeMediaFilename,
  type MediaUrlSigner,
  verifyBearerToken,
} from "../utils/media-signer.js";
import { buildFlowMcpServer } from "./mcp-factory.js";

export interface ManagedHttpSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeenMs: number;
  closed: boolean;
}

export interface FlowHttpAppHandle {
  app: Express;
  sessions: Map<string, ManagedHttpSession>;
  close: () => Promise<void>;
}

export function extractHostHostname(rawHost: string): string {
  const lower = rawHost.trim().toLowerCase();
  if (!lower) return "";
  if (lower.startsWith("[")) {
    const end = lower.indexOf("]");
    if (end !== -1) {
      return lower.slice(1, end);
    }
  }
  const firstColon = lower.indexOf(":");
  const lastColon = lower.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) {
    return lower.slice(0, firstColon);
  }
  return lower;
}

function isAllowedHostHeader(
  hostHeader: string,
  allowedHostsList: string[],
  allowLoopback = false,
): boolean {
  const normalized = hostHeader.trim().toLowerCase();
  const hostname = extractHostHostname(normalized);
  if (allowLoopback && hostname && isLoopbackHost(hostname)) {
    return true;
  }
  return (
    allowedHostsList.includes("*") ||
    allowedHostsList.includes(normalized) ||
    (hostname.length > 0 &&
      (allowedHostsList.includes(hostname) || allowedHostsList.includes(`[${hostname}]`)))
  );
}

export function createFlowHttpApp(deps: {
  config: AppConfig;
  cdp: CdpSessionManager;
  flow: GoogleFlowController;
  queue: FlowJobQueue;
  signer: MediaUrlSigner;
}): FlowHttpAppHandle {
  const { config, cdp, flow, queue, signer } = deps;
  const app = express();
  app.disable("x-powered-by");

  app.use(
    cors({
      origin: false,
      exposedHeaders: ["Mcp-Session-Id"],
      allowedHeaders: ["Content-Type", "Authorization", "Mcp-Session-Id", "Last-Event-ID"],
    }),
  );

  const hostGuard = (req: Request, res: Response, next: NextFunction) => {
    const hostHeader = req.headers.host ?? "";
    if (!isAllowedHostHeader(hostHeader, config.allowedHostsList, false)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: `Forbidden Host header: ${hostHeader}` },
        id: null,
      });
      return;
    }
    next();
  };

  const healthzHostGuard = (req: Request, res: Response, next: NextFunction) => {
    const hostHeader = req.headers.host ?? "";
    if (!isAllowedHostHeader(hostHeader, config.allowedHostsList, true)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: `Forbidden Host header: ${hostHeader}` },
        id: null,
      });
      return;
    }
    next();
  };

  const bearerAuthGuard = (req: Request, res: Response, next: NextFunction) => {
    if (!verifyBearerToken(req.headers.authorization, config.FLOW_MCP_AUTH_TOKEN)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="google-flow-mcp"');
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized: Invalid or missing Bearer token." },
        id: null,
      });
      return;
    }
    next();
  };

  // Mount POST /uploads before global 4mb JSON parser so large base64 images are accepted cleanly.
  app.post(
    "/uploads",
    hostGuard,
    bearerAuthGuard,
    express.json({ limit: "24mb" }),
    async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl : undefined;
        const imageBase64 = typeof body.imageBase64 === "string" ? body.imageBase64 : undefined;
        const filename = typeof body.filename === "string" ? body.filename : undefined;

        const saved = await flow.uploadReferenceImage({ imageUrl, imageBase64, filename });
        res.status(201).json({ ok: true, ...saved });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const codeMatch = message.match(/^([A-Z_]+):/);
        const code = codeMatch ? codeMatch[1] : "UPLOAD_FAILED";
        const status =
          code === "REFERENCE_TOO_LARGE"
            ? 413
            : code === "INVALID_REFERENCE_INPUT" ||
                code === "INVALID_REFERENCE_IMAGE" ||
                code === "INVALID_REFERENCE_URL" ||
                code === "UNSAFE_REFERENCE_URL" ||
                code === "REFERENCE_FETCH_FAILED"
              ? 400
              : 500;
        res.status(status).json({ ok: false, code, message });
      }
    },
  );

  app.use(express.json({ limit: "4mb" }));

  app.get("/healthz", healthzHostGuard, async (_req: Request, res: Response) => {
    const doctor = await cdp.runDoctor(false, 1500);
    res.status(200).json({
      status: "ok",
      transport: config.FLOW_STATELESS_HTTP ? "streamable-http-stateless" : "streamable-http-stateful",
      cdpReachable: doctor.cdpReachable,
      queue: queue.getQueueMetrics(),
    });
  });

  app.get("/media/:filename", hostGuard, (req: Request, res: Response) => {
    const rawParam = Array.isArray(req.params.filename)
      ? req.params.filename[0]
      : (req.params.filename ?? "");
    const exp = typeof req.query.exp === "string" ? req.query.exp : undefined;
    const sig = typeof req.query.sig === "string" ? req.query.sig : undefined;

    if (!isSafeMediaFilename(rawParam) || !signer.verify(rawParam, exp, sig)) {
      res.status(403).json({ error: "Invalid or expired media signature." });
      return;
    }

    const outputRoot = path.resolve(config.outputDirAbs);
    const fullPath = path.resolve(outputRoot, rawParam);
    if (path.dirname(fullPath) !== outputRoot) {
      res.status(403).json({ error: "Forbidden media path." });
      return;
    }

    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ error: "Media file not found." });
      return;
    }

    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(fullPath);
  });

  const sessions = new Map<string, ManagedHttpSession>();

  const closeSession = async (sid: string) => {
    const entry = sessions.get(sid);
    if (!entry || entry.closed) return;
    entry.closed = true;
    sessions.delete(sid);
    await entry.transport.close().catch(() => undefined);
    await entry.server.close().catch(() => undefined);
  };

  const gcTimer = setInterval(() => {
    const cutoff = Date.now() - config.FLOW_SESSION_TTL_MS;
    for (const [sid, entry] of sessions.entries()) {
      if (entry.lastSeenMs < cutoff) {
        void closeSession(sid);
      }
    }
  }, 60_000);
  gcTimer.unref();

  app.post("/mcp", hostGuard, bearerAuthGuard, async (req: Request, res: Response) => {
    try {
      if (config.FLOW_STATELESS_HTTP) {
        const statelessTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        const server = buildFlowMcpServer({ cdp, flow, queue });
        let cleanedUp = false;
        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          statelessTransport.close().catch(() => undefined);
          server.close().catch(() => undefined);
        };
        res.on("close", cleanup);
        await server.connect(statelessTransport);
        await statelessTransport.handleRequest(req, res, req.body);
        return;
      }

      const sessionId = req.get("mcp-session-id");
      if (sessionId) {
        const managed = sessions.get(sessionId);
        if (!managed) {
          res.status(404).json({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message: "Session not found or expired. Re-initialize a new session.",
            },
            id: null,
          });
          return;
        }
        managed.lastSeenMs = Date.now();
        await managed.transport.handleRequest(req, res, req.body);
        return;
      }

      if (isInitializeRequest(req.body)) {
        const server = buildFlowMcpServer({ cdp, flow, queue });
        let managed: ManagedHttpSession | null = null;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            managed = {
              transport,
              server,
              lastSeenMs: Date.now(),
              closed: false,
            };
            sessions.set(id, managed);
          },
        });

        transport.onclose = () => {
          if (managed?.closed) return;
          if (managed) managed.closed = true;
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
          server.close().catch(() => undefined);
        };

        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: Missing valid Mcp-Session-Id header or initialize payload.",
        },
        id: null,
      });
    } catch (err) {
      console.error("[google-flow-mcp] POST /mcp error:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP server error." },
          id: null,
        });
      }
    }
  });

  const handleExistingSession = async (req: Request, res: Response) => {
    if (config.FLOW_STATELESS_HTTP) {
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed in stateless HTTP mode." },
        id: null,
      });
      return;
    }

    const sessionId = req.get("mcp-session-id");
    if (!sessionId) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: Missing Mcp-Session-Id header." },
        id: null,
      });
      return;
    }

    const managed = sessions.get(sessionId);
    if (!managed) {
      res.status(404).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Session not found or expired." },
        id: null,
      });
      return;
    }

    managed.lastSeenMs = Date.now();
    await managed.transport.handleRequest(req, res);
  };

  app.get("/mcp", hostGuard, bearerAuthGuard, handleExistingSession);
  app.delete("/mcp", hostGuard, bearerAuthGuard, handleExistingSession);

  // Return JSON instead of default HTML when clients send malformed JSON or oversized payloads.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === "object") {
      const status = (err as { status?: number; type?: string }).status;
      const type = (err as { type?: string }).type;
      if (type === "entity.too.large" || status === 413) {
        res.status(413).json({
          ok: false,
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds maximum allowed size.",
        });
        return;
      }
      if (err instanceof SyntaxError || status === 400) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error: Malformed JSON request body." },
          id: null,
        });
        return;
      }
    }
    next(err);
  });

  const close = async () => {
    clearInterval(gcTimer);
    await Promise.all(Array.from(sessions.keys()).map((sid) => closeSession(sid)));
    sessions.clear();
  };

  return { app, sessions, close };
}
