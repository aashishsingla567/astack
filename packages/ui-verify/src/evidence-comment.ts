export const stableMarker = "<!-- ui-verify:latest -->";

/**
 * Composes one PR evidence comment sharing video and replay sections for the
 * same tested revision, dropping sections from superseded commits.
 */
export function composeEvidenceComment(
  head: string | null | undefined,
  previous = "",
  updates: { replay?: string; video?: string } = {},
): string {
  const revision = head ?? "outside-git";
  const section = (kind: string) => {
    const start = `<!-- ui-verify:${kind}:begin:${revision} -->`;
    const end = `<!-- ui-verify:${kind}:end:${revision} -->`;
    const first = previous.indexOf(start);
    const last = previous.lastIndexOf(end);
    return first >= 0 && last > first
      ? previous.slice(first + start.length, last).trim()
      : undefined;
  };
  const replay = updates.replay ?? section("replay");
  const video = updates.video ?? section("video");
  const wrap = (kind: string, body: string) =>
    `<!-- ui-verify:${kind}:begin:${revision} -->\n${body.replaceAll(stableMarker, "").trim()}\n<!-- ui-verify:${kind}:end:${revision} -->`;
  function inlineVideo(body: string): string {
    // Existing formatted sections survive replay-only updates without nesting
    // details or duplicating the attachment. New uploads provide raw metadata.
    if (body.startsWith("**Session replay**\n\n")) return body;
    const asset = body.match(/https:\/\/github\.com\/user-attachments\/assets\/[a-zA-Z0-9-]+/)?.[0];
    if (!asset) return body;
    const metadata = body.replaceAll(stableMarker, "").replace(asset, "").trim();
    return `**Session replay**\n\n${asset}\n\n<details>\n<summary>Verification details</summary>\n\n${metadata}\n\n</details>`;
  }
  return `${stableMarker}\n${video ? wrap("video", inlineVideo(video)) + "\n\n" : ""}${replay ? wrap("replay", replay) : ""}\n`;
}
