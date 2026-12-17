import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** Files the pages load from installed packages instead of a CDN. */
const vendor: Record<string, string> = {
  "/vendor/echarts.min.js": require.resolve("echarts/dist/echarts.min.js"),
  "/vendor/lottie.min.js": require.resolve("lottie-web/build/player/lottie.min.js"),
};

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".webm": "video/webm",
};

export interface CorpusServers {
  /** http://127.0.0.1:<port>, the origin every page is opened from. */
  local: string;
  /** http://localhost:<port>, a second origin that sends CORS headers. */
  remote: string;
  stop: () => Promise<void>;
}

/** Resolves `relative` inside `root`, or returns null when it would leave it. */
function inside(root: string, relative: string): string | null {
  const file = path.resolve(root, `.${path.posix.normalize(`/${relative}`)}`);
  return file.startsWith(root + path.sep) ? file : null;
}

/**
 * Starts the two loopback origins the corpus needs. Nothing is fetched from the internet:
 * pages and assets come from this folder, chart and animation libraries from node_modules,
 * and the test video from `mediaDir` (generated at setup).
 */
export async function startCorpusServers({ mediaDir }: { mediaDir: string }): Promise<CorpusServers> {
  const origins = { local: "", remote: "" };

  async function respond(request: Request, cors: boolean): Promise<Response> {
    const url = new URL(request.url);
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (cors) headers["access-control-allow-origin"] = "*";
    let file: string | null = null;
    const vendored = vendor[url.pathname];
    if (vendored) file = vendored;
    else if (url.pathname.startsWith("/pages/")) file = inside(path.join(here, "pages"), url.pathname.slice(7));
    else if (url.pathname.startsWith("/assets/")) file = inside(path.join(here, "assets"), url.pathname.slice(8));
    else if (url.pathname.startsWith("/media/")) file = inside(mediaDir, url.pathname.slice(7));
    if (!file) return new Response("not found", { status: 404, headers });
    const ext = path.extname(file);
    headers["content-type"] = types[ext] ?? "application/octet-stream";
    const body = Bun.file(file);
    if (!(await body.exists())) return new Response("not found", { status: 404, headers });
    if (ext === ".html" || ext === ".css") {
      const text = (await body.text())
        .replaceAll("__REMOTE__", origins.remote)
        .replaceAll("__LOCAL__", origins.local);
      return new Response(text, { headers });
    }
    return new Response(body, { headers });
  }

  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => respond(r, false) });
  const remote = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => respond(r, true) });
  origins.local = `http://127.0.0.1:${local.port}`;
  // Same loopback interface, different host and port: the browser treats it as another site.
  origins.remote = `http://localhost:${remote.port}`;
  return {
    local: origins.local,
    remote: origins.remote,
    async stop() {
      await Promise.all([local.stop(true), remote.stop(true)]);
    },
  };
}
