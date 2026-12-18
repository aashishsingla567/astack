export const stableMarker = "<!-- ui-verify:latest -->";

/**
 * Composes the PR evidence comment for the current video upload, replacing
 * any previous comment content when the tested revision changes.
 */
export function composeEvidenceComment(
  head: string | null | undefined,
  previous = "",
  updates: { video?: string } = {},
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
  const video = updates.video ?? section("video");
  const wrap = (kind: string, body: string) =>
    `<!-- ui-verify:${kind}:begin:${revision} -->\n${body.replaceAll(stableMarker, "").trim()}\n<!-- ui-verify:${kind}:end:${revision} -->`;
  function inlineVideo(body: string): string {
    // Existing formatted sections survive re-composition without nesting details.
    if (body.startsWith("**Review video**\n\n")) return body;
    const asset = body.match(/https:\/\/github\.com\/user-attachments\/assets\/[a-zA-Z0-9-]+/)?.[0];
    if (!asset) return body;
    const metadata = body.replaceAll(stableMarker, "").replace(asset, "").trim();
    return `**Review video**\n\n${asset}\n\n<details>\n<summary>Verification details</summary>\n\n${metadata}\n\n</details>`;
  }
  return `${stableMarker}\n${video ? `${wrap("video", inlineVideo(video))}\n` : ""}\n`;
}
