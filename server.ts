// C2: Load .env before reading PORT, TZ, or DATABASE_URL (never prints secrets)
import "dotenv/config";

// Enforce Asia/Kolkata timezone default across Node process on Linux servers
process.env.TZ = process.env.TZ || "Asia/Kolkata";

// C1: Ensure globalThis.AsyncLocalStorage is available before any Next.js 16 App Router transitive imports
import { AsyncLocalStorage } from "node:async_hooks";
if (!(globalThis as any).AsyncLocalStorage) {
  (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;
}

import { createServer } from "http";
import { parse } from "url";
import next from "next";

const dev = process.env.NODE_ENV !== "production";
const hostname = "localhost";
const port = parseInt(process.env.PORT || "3000", 10);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

app.prepare().then(async () => {
  console.log("Next.js started. Booting single-owner WhatsApp Manager in main process.");

  // Dynamically import after app.prepare() so Next.js 16 server runtime is fully initialized
  const { whatsappManager } = await import("./src/lib/whatsapp-manager");
  const { GbpPostPublisherService } = await import("./src/services/gbp-post-publisher.service");

  // Boot single-owner WhatsApp Manager (acquires dedicated PostgreSQL advisory lock before opening sockets)
  if (process.env.WA_LOCAL_MOCK_MODE === "true" && process.env.NODE_ENV !== "production") {
    console.warn("[Server] WA_LOCAL_MOCK_MODE=true — Running in SAFE LOCAL MOCK MODE (0 real Baileys sockets, 0 real WhatsApp traffic).");
    await whatsappManager.startLocalMockMode();
  } else if (process.env.WA_PAUSED === "true") {
    console.warn("[Server] WA_PAUSED=true — WhatsApp Manager will remain paused (0 sockets opened).");
  } else {
    await whatsappManager.startOwnerProcess();
  }

  // Background sweep for scheduled GBP posts (runs every 2 minutes)
  const runGbpSweep = async () => {
    try {
      await GbpPostPublisherService.publishDuePosts();
    } catch (err) {
      console.error("[Background Runner] GBP posts sweep error:", err);
    }
  };

  // Run on startup and every 2 minutes
  const gbpStartupTimer = setTimeout(runGbpSweep, 5000);
  const gbpIntervalTimer = setInterval(runGbpSweep, 2 * 60 * 1000);

  const server = createServer(async (req, res) => {
    try {
      const parsedUrl = parse(req.url!, true);
      await handle(req, res, parsedUrl);
    } catch (err) {
      console.error("Error occurred handling", req.url, err);
      res.statusCode = 500;
      res.end("internal server error");
    }
  })
    .once("error", (err) => {
      console.error(err);
      process.exit(1);
    })
    .listen(port, () => {
      console.log(`> Ready on http://${hostname}:${port}`);
    });

  // Graceful shutdown: cleanly end Baileys sockets (NEVER logout), release PG advisory locks, close HTTP server
  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}. Initiating graceful single-owner shutdown...`);
    clearTimeout(gbpStartupTimer);
    clearInterval(gbpIntervalTimer);

    const forceExitTimer = setTimeout(() => {
      console.error("[Server] Graceful shutdown timed out after 12s; forcing exit.");
      process.exit(1);
    }, 12_000);
    if (forceExitTimer.unref) forceExitTimer.unref();

    try {
      await whatsappManager.gracefulShutdown(signal);
    } catch (err) {
      console.error("[Server] WhatsApp graceful shutdown error:", err);
    }

    // L1: Drain keep-alive HTTP connections cleanly so Caddy sockets do not stall shutdown
    await new Promise<void>((resolve) => {
      const drainTimer = setTimeout(() => {
        (server as any).closeAllConnections?.();
        resolve();
      }, 3_000);
      if (drainTimer.unref) drainTimer.unref();

      server.close(() => {
        clearTimeout(drainTimer);
        resolve();
      });
      (server as any).closeIdleConnections?.();
    });
    clearTimeout(forceExitTimer);
    console.log("[Server] Graceful shutdown complete.");
    process.exit(0);
  };

  process.once("SIGTERM", () => void gracefulShutdown("SIGTERM"));
  process.once("SIGINT", () => void gracefulShutdown("SIGINT"));
});

