import { command } from "./runtime.ts";

export async function probeBinary(binary: string, probeArgs: string[]) {
  const res = await command([binary, ...probeArgs], { allowFailure: true }).catch(() => null);
  if (!res || res.code !== 0) return { available: false as const, version: null };
  const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
  return { available: true as const, version: firstLine };
}

export async function runtimeDoctor() {
  const bunStatus = process.versions.bun
    ? { available: true as const, version: process.versions.bun }
    : await probeBinary("bun", ["--version"]);
  const nodeStatus = await probeBinary("node", ["--version"]);
  if (!bunStatus.available && !nodeStatus.available) {
    throw new Error("Neither Bun nor Node runtime is available");
  }
  return {
    status: "ok",
    runtime: {
      active: process.versions.bun ? "bun" : "node",
      bun: bunStatus,
      node: nodeStatus,
    },
  };
}

if (import.meta.main) console.log(JSON.stringify(await runtimeDoctor(), null, 2));
