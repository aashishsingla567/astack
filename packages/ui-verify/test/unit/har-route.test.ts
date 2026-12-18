import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { bundleHarPath, readBundleHar } from "../../src/bundle.ts";
import { createHarRouteHandler, type HarRouteLike } from "../../src/render/session.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

interface RecordedFulfillment {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

function makeFakeRoute(options: {
  url: string;
  method?: string;
  headers?: Array<{ name: string; value: string }>;
  postData?: Buffer | null;
}): {
  route: HarRouteLike;
  fulfilled: () => RecordedFulfillment | undefined;
  didFallback: () => boolean;
} {
  let fulfillment: RecordedFulfillment | undefined;
  let fallbackCalled = false;
  const route: HarRouteLike = {
    request: () => ({
      url: () => options.url,
      method: () => options.method ?? "GET",
      headersArray: async () => options.headers ?? [],
      postDataBuffer: () => options.postData ?? null,
    }),
    fulfill: async (response) => {
      fulfillment = response;
    },
    fallback: async () => {
      fallbackCalled = true;
    },
  };
  return {
    route,
    fulfilled: () => fulfillment,
    didFallback: () => fallbackCalled,
  };
}

test("createHarRouteHandler serves verified sha1 bodies, strips transport headers, follows redirects, skips status -1, and falls back on miss", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-har-route-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));

  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const imgSha1 = createHash("sha1").update(imgBytes).digest("hex");
  const imgFile = `${imgSha1}.png`;
  await fs.writeFile(path.join(dir, imgFile), imgBytes);

  const finalBytes = Buffer.from("body { color: rgb(1, 2, 3); }", "utf8");
  const finalSha1 = createHash("sha1").update(finalBytes).digest("hex");
  const finalFile = `${finalSha1}.css`;
  await fs.writeFile(path.join(dir, finalFile), finalBytes);

  await fs.writeFile(
    bundleHarPath(dir),
    JSON.stringify({
      log: {
        version: "1.2",
        entries: [
          {
            request: { method: "GET", url: "http://example.test/aborted.png" },
            response: { status: -1, statusText: "" },
          },
          {
            request: { method: "GET", url: "http://example.test/logo.png" },
            response: {
              status: 200,
              statusText: "OK",
              headers: [
                { name: "content-type", value: "image/png" },
                { name: "content-encoding", value: "gzip" },
                { name: "content-length", value: "999" },
                { name: "cache-control", value: "max-age=60" },
              ],
              content: { size: imgBytes.length, mimeType: "image/png", _file: imgFile },
            },
          },
          {
            request: { method: "GET", url: "http://example.test/old.css" },
            response: {
              status: 302,
              statusText: "Found",
              headers: [{ name: "location", value: "/new.css" }],
            },
          },
          {
            request: { method: "GET", url: "http://example.test/new.css" },
            response: {
              status: 200,
              statusText: "OK",
              headers: [],
              content: { size: finalBytes.length, mimeType: "text/css", _file: finalFile },
            },
          },
        ],
      },
    }),
  );

  const verifiedHar = await readBundleHar(dir);
  assert.ok(verifiedHar);
  const handle = createHarRouteHandler(verifiedHar);

  // 1. Serves recorded asset and strips content-encoding / content-length
  const hit = makeFakeRoute({ url: "http://example.test/logo.png" });
  await handle(hit.route);
  assert.equal(hit.didFallback(), false);
  const hitRes = hit.fulfilled();
  assert.ok(hitRes);
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.headers?.["content-type"], "image/png");
  assert.equal(hitRes.headers?.["cache-control"], "max-age=60");
  assert.equal(hitRes.headers?.["content-encoding"], undefined);
  assert.equal(hitRes.headers?.["content-length"], undefined);
  assert.equal(Buffer.isBuffer(hitRes.body) && hitRes.body.equals(imgBytes), true);

  // 2. Follows 302 redirect to final recorded entry and fills content-type from mimeType
  const redir = makeFakeRoute({ url: "http://example.test/old.css" });
  await handle(redir.route);
  assert.equal(redir.didFallback(), false);
  assert.equal(redir.fulfilled()?.status, 200);
  assert.equal(redir.fulfilled()?.headers?.["content-type"], "text/css");
  const redirBody = redir.fulfilled()?.body;
  assert.equal(Buffer.isBuffer(redirBody) && redirBody.equals(finalBytes), true);

  // 3. Skips status -1 failed entry and falls back to sealed catch-all (assetMisses)
  const aborted = makeFakeRoute({ url: "http://example.test/aborted.png" });
  await handle(aborted.route);
  assert.equal(aborted.didFallback(), true);
  assert.equal(aborted.fulfilled(), undefined);

  // 4. Falls back cleanly on unrecorded URL so sealed catch-all counts assetMisses
  const miss = makeFakeRoute({ url: "http://example.test/missing.png" });
  await handle(miss.route);
  assert.equal(miss.didFallback(), true);
  assert.equal(miss.fulfilled(), undefined);
});
