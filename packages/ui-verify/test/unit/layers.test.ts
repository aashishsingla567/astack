import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const ALLOWED_EXTERNAL = new Set(["zod", "rrweb", "@playwright/test", "@playwright/test/reporter"]);
const ALLOWED: Record<string, readonly string[]> = {
  util: [],
  schemas: [],
  fsutil: [],
  "evidence-comment": [],
  "globals.d": ["schemas"],
  "rrweb-events": ["schemas"],
  proc: ["util"],
  project: ["fsutil", "proc", "schemas", "util"],
  bundle: ["fsutil", "rrweb-events", "schemas", "util"],
  "capture/identity": [],
  "capture/overlay": [],
  "capture/recorder": [],
  "capture/reporter": ["schemas", "capture/identity"],
  "capture/attach": ["bundle", "project", "schemas", "capture/recorder", "util"],
  "capture/fixture": ["schemas", "capture/attach", "capture/identity", "capture/reporter", "util"],
  replay: ["rrweb-events", "schemas"],
  "render/plugins": [],
  "render/frames": ["rrweb-events", "schemas"],
  "render/page": ["project", "render/plugins"],
  "render/session": [
    "bundle",
    "proc",
    "project",
    "render/frames",
    "render/page",
    "rrweb-events",
    "schemas",
    "util",
  ],
  "render/encode": [
    "fsutil",
    "proc",
    "project",
    "render/frames",
    "render/session",
    "schemas",
    "util",
  ],
  publish: ["fsutil", "proc", "project", "evidence-comment", "schemas"],
  check: ["bundle", "capture/overlay", "capture/reporter", "proc", "project", "schemas", "util"],
  look: ["proc", "project", "schemas"],
  record: ["bundle", "capture/attach", "proc", "project"],
  query: [
    "bundle",
    "fsutil",
    "proc",
    "project",
    "render/frames",
    "render/page",
    "render/session",
    "rrweb-events",
    "schemas",
    "util",
  ],
  cli: [
    "capture/reporter",
    "check",
    "look",
    "proc",
    "project",
    "publish",
    "query",
    "record",
    "render/encode",
    "render/frames",
    "schemas",
    "util",
  ],
};
const toKey = (filePath: string) => path.relative(srcDir, filePath).replace(/\\/g, "/").replace(/\.ts$/, "");
const walkTs = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walkTs(full) : entry.name.endsWith(".ts") ? [full] : [];
  });

test("src module imports respect the layer edge table with no cycles or Bun imports", () => {
  const graph = new Map<string, string[]>();
  for (const file of walkTs(srcDir)) {
    const mod = toKey(file);
    assert.ok(Object.hasOwn(ALLOWED, mod), `Unregistered src module in layers table: ${mod}`);
    const edges: string[] = [];
    for (const ref of ts.preProcessFile(fs.readFileSync(file, "utf8"), true, true).importedFiles) {
      if (ref.fileName.startsWith(".")) {
        const target = toKey(path.resolve(path.dirname(file), ref.fileName));
        assert.ok(ALLOWED[mod]?.includes(target), `Disallowed layer edge: ${mod} -> ${target}`);
        edges.push(target);
      } else {
        assert.ok(ref.fileName.startsWith("node:") || ALLOWED_EXTERNAL.has(ref.fileName), `Disallowed external import in ${mod}: ${ref.fileName}`);
      }
    }
    graph.set(mod, edges);
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (node: string, stack: string[]) => {
    if (state.get(node) === "done") return;
    assert.notEqual(state.get(node), "visiting", `Import cycle detected: ${[...stack, node].join(" -> ")}`);
    state.set(node, "visiting");
    for (const next of graph.get(node) ?? []) visit(next, [...stack, node]);
    state.set(node, "done");
  };
  for (const node of graph.keys()) visit(node, []);
});
