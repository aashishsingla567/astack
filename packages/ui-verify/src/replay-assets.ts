// Resolve the toolkit's pinned dependency even when capture is loaded by a
// different project's Playwright transform hook.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isRecord } from "./types.ts";

// Plain path join on purpose: avoids bundler data-URL inlining for static assets.
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.dirname(createRequire(import.meta.url).resolve("rrweb"));
const packageJson: unknown = JSON.parse(
  fs.readFileSync(path.join(dist, "../package.json"), "utf8"),
);
if (!isRecord(packageJson) || typeof packageJson.version !== "string") {
  throw new Error("Invalid rrweb package.json");
}

export default {
  dist,
  version: packageJson.version,
  notices: path.join(here, "replay-notices.txt"),
  css: path.join(here, "replay-player.css"),
};
