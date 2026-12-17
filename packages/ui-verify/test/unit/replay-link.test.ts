import { test } from "bun:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { replayPlaybackLink } from "../../src/replay-link.ts";

test("small replay links carry the exact artifact bytes; large captures use fallback", () => {
  const recording = {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    documents: [{ documentId: "one", events: [{ type: 2, timestamp: 1 }] }],
  };
  const bytes = gzipSync(JSON.stringify(recording));
  const rawLink = replayPlaybackLink(bytes, "https://example.com/player/");
  assert.ok(rawLink);
  const link = new URL(rawLink);
  assert.deepEqual(Buffer.from(link.hash.slice("#replay=".length), "base64url"), bytes);
  assert.equal(replayPlaybackLink(Buffer.alloc(5501), "https://example.com/player/"), null);
  assert.throws(
    () => replayPlaybackLink(bytes, "https://example.com/player/?secret=1"),
    /plain HTTPS/,
  );
  assert.throws(() => replayPlaybackLink(gzipSync("{}"), "https://example.com/player/"), /Invalid/);
});
