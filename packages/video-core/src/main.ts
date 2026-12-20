#!/usr/bin/env bun
import path from "node:path";
import { parseFlags, print } from "automation-core/cli";
import { mediaDoctor } from "./doctor.ts";
import { errorMessage } from "automation-core/schema";
import { buildVideo } from "./build.ts";
import { recordReadiness, recordWalkthrough } from "./record.ts";
import { verifyWalkthrough } from "./verify.ts";
import { loadVoiceSpec } from "./voice.ts";

async function main() {
  const [, , operation, ...args] = process.argv;
  const { flags, needed, optionalFlag } = parseFlags(args);
  if (!operation || ["help", "--help"].includes(operation)) {
    console.log(`video-core 0.1.0

doctor --self
record --url URL --scenario FILE --dir DIR [--headed]
build --dir DIR [--voice-config FILE]
verify --dir DIR [--level quick|full]

The scenario must export a default async function that receives { page, walk, expect }.
Build uses DIR/voice.json when present and silent timing otherwise.
See ${path.resolve(import.meta.dir, "../README.md")}`);
    return;
  }
  if (operation === "doctor") {
    if (flags.self !== true) throw new Error("Pass --self");
    print({ ...(await mediaDoctor()), record: await recordReadiness() });
    return;
  }
  if (operation === "record") {
    const recorded = await recordWalkthrough({
      url: needed("url"),
      scenario: needed("scenario"),
      dir: needed("dir"),
      headed: flags.headed === true,
    });
    print(recorded);
    if (recorded.failure !== undefined) process.exitCode = 1;
    return;
  }
  if (operation === "build") {
    const dir = path.resolve(needed("dir"));
    print(await buildVideo(dir, await loadVoiceSpec(optionalFlag("voice-config"), dir)));
    return;
  }
  if (operation === "verify") {
    const level = optionalFlag("level") ?? "full";
    if (level !== "quick" && level !== "full") throw new Error("--level must be quick or full");
    const results = await verifyWalkthrough(path.resolve(needed("dir")), level);
    print(results);
    if (results.some((result) => !result.ok)) process.exitCode = 1;
    return;
  }
  throw new Error(`Unknown operation: ${operation}`);
}

main().catch((error) => {
  console.error(`video-core: ${errorMessage(error)}`);
  process.exitCode = 2;
});
