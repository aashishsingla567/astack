import http from "node:http";
import fs from "node:fs";
import path from "node:path";

// --- Config ---

const DEFAULT_PORT = Number(process.env.LOG_SERVER_PORT ?? 19876);
const DEFAULT_LOG_PATH = path.resolve(".debug", "logs.jsonl");

// --- Server ---

export function createLogServer(logPath: string = DEFAULT_LOG_PATH): http.Server {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });

  return http.createServer((req, res) => {
    // CORS headers for browser clients
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "POST" && req.url === "/log") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        try {
          const parsed: unknown = JSON.parse(body);
          fs.mkdirSync(path.dirname(logPath), { recursive: true });
          fs.appendFileSync(logPath, `${JSON.stringify(parsed)}\n`);
          res.writeHead(200);
          res.end("ok");
        } catch {
          res.writeHead(400);
          res.end("invalid json");
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });
}

if (import.meta.main) {
  const server = createLogServer(DEFAULT_LOG_PATH);

  server.listen(DEFAULT_PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Log server listening on http://localhost:${DEFAULT_PORT}/log`);
    // eslint-disable-next-line no-console
    console.log(`Writing to ${DEFAULT_LOG_PATH}`);
  });

  // Graceful shutdown
  process.on("SIGINT", () => {
    // eslint-disable-next-line no-console
    console.log("\nShutting down log server...");
    server.close(() => process.exit(0));
  });

  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
  });
}
