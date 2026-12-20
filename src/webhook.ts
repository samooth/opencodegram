import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { BotDeps } from "./context.js";
import { dispatchPolledUpdate } from "./updates.js";
import type { TelegramUpdate } from "./telegram.js";

export type WebhookServer = {
  url: string;
  stop: () => void;
  /** Actual bound port (useful when WEBHOOK_PORT is 0 in tests). */
  port: () => number;
};

export function createWebhookServer(deps: BotDeps): WebhookServer {
  const { config, metrics } = deps;
  const host = "0.0.0.0";
  const port = config.WEBHOOK_PORT;
  const path = config.WEBHOOK_PATH;
  const secret = config.WEBHOOK_SECRET;
  const processed = new Set<number>();

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (request.method === "GET" && url.pathname === "/health") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ status: "ok", mode: "webhook" }));
      return;
    }
    if (request.method === "POST" && url.pathname === path) {
      const providedSecret = request.headers["x-telegram-bot-api-secret-token"];
      // Fail closed: a webhook without a configured secret is not allowed.
      const provided = Array.isArray(providedSecret) ? providedSecret[0] : providedSecret;
      // Compare BYTE lengths: timingSafeEqual throws on a length mismatch and a
      // multibyte header with the same string length as the secret must be a
      // clean 403, never an exception inside the request listener.
      const providedBuf = typeof provided === "string" ? Buffer.from(provided) : undefined;
      const secretBuf = typeof secret === "string" ? Buffer.from(secret) : undefined;
      const secretOk =
        !!secretBuf && !!providedBuf && providedBuf.length === secretBuf.length &&
        timingSafeEqual(providedBuf, secretBuf);
      if (!secretOk) {
        response.statusCode = 403;
        response.end("Forbidden");
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let finished = false;
      const MAX_BODY = 1_000_000;
      request.on("data", (chunk: Buffer) => {
        if (finished) return;
        total += chunk.length;
        if (total > MAX_BODY) {
          finished = true;
          response.statusCode = 413;
          response.end("Payload Too Large");
          // Drain the rest instead of destroying the socket: destroying right
          // after end() can abort the response before the client reads it.
          request.resume();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", async () => {
        if (finished) return;
        finished = true;
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          const update = (raw ? JSON.parse(raw) : {}) as TelegramUpdate;
          if (typeof update.update_id === "number") {
            if (processed.has(update.update_id)) {
              response.statusCode = 200;
              response.end("OK");
              return;
            }
            processed.add(update.update_id);
            if (processed.size > 10000) {
              const oldest = processed.values().next().value;
              if (oldest !== undefined) processed.delete(oldest);
            }
          }
          metrics?.inc("webhook_updates");
          response.statusCode = 200;
          response.end("OK");
          // Use the same dispatcher as long polling: per-chat serialization and
          // in-flight tracking (so shutdown drains webhook work too).
          dispatchPolledUpdate(deps, update);
        } catch (err) {
          console.error("[webhook]", err);
          metrics?.recordError(String(err));
          if (!response.headersSent) {
            response.statusCode = 400;
            response.end("Bad Request");
          }
        }
      });
      return;
    }
    response.statusCode = 404;
    response.end("Not found");
  });

  server.listen(port, host, () => {
    const address = server.address();
    const bound = address && typeof address === "object" ? address.port : port;
    console.log(`[webhook] listening on http://${host}:${bound}${path}`);
  });

  return {
    url: `http://${host}:${port}`,
    stop: () => server.close(),
    port: () => {
      const address = server.address();
      return typeof address === "object" && address ? address.port : 0;
    },
  };
}
