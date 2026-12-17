import { gunzipSync } from "node:zlib";
import { validateRecording } from "./replay.ts";

// Small previews travel in the PR link's fragment, never to the player host.
// Full recordings remain in the authenticated PR artifact. Larger captures use
// the existing MP4/artifact fallback rather than an oversized or broken URL.
export function replayPlaybackLink(bytes: Buffer, playerUrl: string): string | null {
  const url = new URL(playerUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Replay player URL must be a plain HTTPS URL");
  }
  if (bytes.length > 5500) return null;
  const parsed: unknown = JSON.parse(gunzipSync(bytes, { maxOutputLength: 15_000_000 }).toString());
  validateRecording(parsed);
  url.hash = "replay=" + bytes.toString("base64url");
  return url.href;
}
