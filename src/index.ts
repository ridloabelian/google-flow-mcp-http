#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CdpSessionManager } from "./browser/cdp-manager.js";
import { isLoopbackHost, loadConfig } from "./config.js";
import { GoogleFlowController } from "./flow/controller.js";
import { FlowJobQueue } from "./queue/job-queue.js";
import { createFlowHttpApp } from "./server/http-app.js";
import { buildFlowMcpServer } from "./server/mcp-factory.js";
import { MediaUrlSigner } from "./utils/media-signer.js";

async function main() {
  const args = new Set(process.argv.slice(2));
  const config = loadConfig();

  const cdp = new CdpSessionManager(config);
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

  if (args.has("--doctor")) {
    const report = await cdp.runDoctor(args.has("--close-hung"));
    console.error(JSON.stringify(report, null, 2));
    process.exit(report.cdpReachable ? 0 : 1);
  }

  if (args.has("--stdio")) {
    const stdioServer = buildFlowMcpServer({ cdp, flow, queue });
    const transport = new StdioServerTransport();
    await stdioServer.connect(transport);
    console.error("[google-flow-mcp] Running on stdio transport");
    return;
  }

  if (!config.FLOW_MCP_AUTH_TOKEN) {
    if (!config.FLOW_ALLOW_INSECURE_NO_AUTH && !isLoopbackHost(config.HOST)) {
      console.error(
        `[ERROR] Refusing to bind non-loopback host (${config.HOST}) without FLOW_MCP_AUTH_TOKEN. Set FLOW_MCP_AUTH_TOKEN (recommended), bind HOST=127.0.0.1, or explicitly set FLOW_ALLOW_INSECURE_NO_AUTH=true for trusted internal testing.`,
      );
      process.exit(1);
    }
    console.error(
      "[WARN] FLOW_MCP_AUTH_TOKEN is empty! Configure a strong secret token before exposing /mcp beyond local loopback.",
    );
  }

  const httpApp = createFlowHttpApp({ config, cdp, flow, queue, signer });

  const httpServer = httpApp.app.listen(config.PORT, config.HOST, () => {
    console.error(
      `[google-flow-mcp] Streamable HTTP listening at http://${config.HOST}:${config.PORT}/mcp (CDP: ${config.FLOW_CDP_URL})`,
    );
  });

  // Allow long-running video generation SSE streams without hitting Node's 300s default requestTimeout.
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60_000;
  httpServer.keepAliveTimeout = 65_000;

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error("[google-flow-mcp] Shutting down gracefully...");
    await httpApp.close();
    await cdp.gracefulDetach();
    httpServer.close(() => process.exit(0));
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[google-flow-mcp] Fatal startup error:", err);
  process.exit(1);
});
