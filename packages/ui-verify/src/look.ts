import {
  appTargetForConfig,
  formatRunId,
  resolveTargetConfig,
  withApp,
} from "./check.ts";
import { VERB_CAPS_MS, withCap } from "./proc.ts";
import { launchChromium } from "./project.ts";
import { isRecord } from "./schema.ts";

export interface LookOptions {
  root?: string;
  configPath?: string;
  targetPath: string;
  maxLines?: number;
  explicitUrl?: string;
  capMs?: number | null;
}

export interface LookResult {
  url: string;
  grids: Array<{ name: string; rows: string | null; columns: string[] }>;
  snapshotLines: string[];
  truncatedCount: number;
  lines: string[];
  text: string;
}

/** Opens `targetPath` against the owned app server and prints its ARIA snapshot and grid summary. */
export async function runLook(options: LookOptions): Promise<LookResult> {
  const capMs = options.capMs === undefined ? VERB_CAPS_MS.look : options.capMs;
  const maxLines = options.maxLines ?? 120;
  const { root, config } = await resolveTargetConfig(options);
  const runId = formatRunId();

  return withCap(capMs, async (signal) =>
    withApp(
      appTargetForConfig({
        root,
        config,
        runId,
        explicitUrl: options.explicitUrl,
        signal,
      }),
      async (baseURL) => {
        const browser = await launchChromium(root);
        try {
          const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
          await page.goto(new URL(options.targetPath, baseURL).href, { waitUntil: "load" });
          let networkIdleTimedOut = false;
          try {
            await page.waitForLoadState("networkidle", { timeout: 2500 });
          } catch (error) {
            if (error instanceof Error && error.name === "TimeoutError") {
              networkIdleTimedOut = true;
            } else {
              throw error;
            }
          }
          const rawGrids: unknown = await page.evaluate(() =>
            [...document.querySelectorAll('[role="grid"]')].map((g) => ({
              name: g.getAttribute("aria-label") ?? "",
              rows: g.getAttribute("aria-rowcount"),
              columns: [...g.querySelectorAll('[role="columnheader"]')].map((h) =>
                h instanceof HTMLElement ? h.innerText.trim() : (h.textContent ?? "").trim(),
              ),
            })),
          );
          const grids: LookResult["grids"] = Array.isArray(rawGrids)
            ? rawGrids.flatMap((item) => {
                if (!isRecord(item) || typeof item.name !== "string") return [];
                const rows = typeof item.rows === "string" ? item.rows : null;
                const columns = Array.isArray(item.columns)
                  ? item.columns.filter((c): c is string => typeof c === "string")
                  : [];
                return [{ name: item.name, rows, columns }];
              })
            : [];

          const tree = (await page.locator("body").ariaSnapshot()).split("\n");
          const shown = tree.slice(0, maxLines);
          const truncatedCount = Math.max(0, tree.length - shown.length);
          const lines = [
            `PAGE ${page.url()}`,
            ...grids.map(
              (g) =>
                `GRID${g.name ? ` "${g.name}"` : ""}: ${g.rows ?? "unknown"} rows including the header; columns ${g.columns.join(", ")}.`,
            ),
            ...shown,
            ...(truncatedCount > 0
              ? [`NOTE ${truncatedCount} more lines; pass --max-lines to see them.`]
              : []),
            ...(networkIdleTimedOut
              ? ["NOTE networkidle wait timed out after 2500 ms; page may still have open requests."]
              : []),
            `RESULT 1 page, ${grids.length} ${grids.length === 1 ? "grid" : "grids"}`,
          ];
          return {
            url: page.url(),
            grids,
            snapshotLines: shown,
            truncatedCount,
            lines,
            text: lines.join("\n"),
          };
        } finally {
          await browser.close();
        }
      },
    ),
  );
}
