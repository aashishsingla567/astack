import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SchemaError, isMissingPathError, isRecord, parsePackageVersion } from "./schemas";

export const VERSIONED_MANIFESTS = [
  ".claude-plugin/marketplace.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  ".antigravity-plugin/plugin.json",
] as const;

export type SyncVersionsResult = {
  readonly version: string;
  readonly updated: readonly string[];
  readonly upToDate: readonly string[];
  readonly issues: readonly string[];
};

function updateManifestDocument(
  relPath: string,
  parsed: unknown,
  targetVersion: string,
): { readonly nextDoc: Record<string, unknown>; readonly drifted: readonly string[] } {
  if (!isRecord(parsed)) {
    throw new SchemaError([`${relPath} must contain a JSON object`]);
  }

  const drifted: string[] = [];
  const nextDoc: Record<string, unknown> = { ...parsed };

  if (relPath === ".claude-plugin/marketplace.json") {
    const metadata = parsed["metadata"];
    if (isRecord(metadata)) {
      const currentMetaVersion = metadata["version"];
      if (currentMetaVersion !== targetVersion) {
        drifted.push(`${relPath}: metadata.version is ${String(currentMetaVersion)}, expected ${targetVersion}`);
        nextDoc["metadata"] = { ...metadata, version: targetVersion };
      }
    }

    const plugins = parsed["plugins"];
    if (Array.isArray(plugins)) {
      const nextPlugins = plugins.map((plugin, index) => {
        if (!isRecord(plugin)) {
          drifted.push(`${relPath}: plugins[${index}] must be an object`);
          return plugin;
        }
        const currentPluginVersion = plugin["version"];
        if (currentPluginVersion !== targetVersion) {
          const pluginName = typeof plugin["name"] === "string" ? plugin["name"] : `plugins[${index}]`;
          drifted.push(
            `${relPath}: ${pluginName}.version is ${String(currentPluginVersion)}, expected ${targetVersion}`,
          );
          return { ...plugin, version: targetVersion };
        }
        return plugin;
      });
      nextDoc["plugins"] = nextPlugins;
    } else {
      drifted.push(`${relPath}: plugins must be an array`);
    }

    return { nextDoc, drifted };
  }

  const currentVersion = parsed["version"];
  if (currentVersion !== targetVersion) {
    drifted.push(`${relPath}: version is ${String(currentVersion)}, expected ${targetVersion}`);
    nextDoc["version"] = targetVersion;
  }

  return { nextDoc, drifted };
}

/** Reads root `package.json` version and syncs or checks all plugin manifests. */
export async function syncVersions(options: {
  readonly rootDir: string;
  readonly check?: boolean;
}): Promise<SyncVersionsResult> {
  const root = resolve(options.rootDir);
  const check = options.check ?? false;
  const rootPkgRaw: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const version = parsePackageVersion(rootPkgRaw);

  const updated: string[] = [];
  const upToDate: string[] = [];
  const issues: string[] = [];

  for (const relPath of VERSIONED_MANIFESTS) {
    const absPath = join(root, relPath);
    let rawText: string;
    try {
      rawText = await readFile(absPath, "utf8");
    } catch (error) {
      if (isMissingPathError(error)) {
        issues.push(`${relPath} is missing; run "bun scripts/sync-manifests.ts"`);
        continue;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      issues.push(`${relPath} is not valid JSON: ${error.message}`);
      continue;
    }

    let nextDoc: Record<string, unknown>;
    let drifted: readonly string[];
    try {
      ({ nextDoc, drifted } = updateManifestDocument(relPath, parsed, version));
    } catch (error) {
      if (!(error instanceof SchemaError)) throw error;
      issues.push(...error.issues);
      continue;
    }

    if (drifted.length === 0) {
      upToDate.push(relPath);
      continue;
    }

    if (check) {
      issues.push(...drifted);
      continue;
    }

    await writeFile(absPath, `${JSON.stringify(nextDoc, null, 2)}\n`, "utf8");
    updated.push(relPath);
  }

  return { version, updated, upToDate, issues };
}

function parseCliArgs(argv: readonly string[]): { readonly rootDir: string; readonly check: boolean } {
  let rootDir = resolve(import.meta.dir, "..");
  let check = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new SchemaError(["--root requires a directory path"]);
      }
      rootDir = resolve(value);
      index += 1;
    } else if (arg !== undefined) {
      throw new SchemaError([`unknown argument: ${arg}`]);
    }
  }

  return { rootDir, check };
}

if (import.meta.main) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const result = await syncVersions(args);
    if (result.issues.length > 0) {
      console.error(`sync-versions found ${result.issues.length} problem(s):`);
      for (const issue of result.issues) console.error(`  - ${issue}`);
      process.exit(1);
    }
    if (args.check) {
      console.log(`sync-versions check passed: all ${result.upToDate.length} manifests at ${result.version}.`);
    } else {
      console.log(
        `sync-versions complete (${result.version}): ${result.updated.length} updated, ${result.upToDate.length} unchanged.`,
      );
    }
  } catch (error) {
    if (error instanceof SchemaError) {
      for (const issue of error.issues) console.error(issue);
      process.exit(1);
    }
    throw error;
  }
}
