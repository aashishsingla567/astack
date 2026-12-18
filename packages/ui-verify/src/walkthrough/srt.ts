export const CAPTION_WIDTH = 42;

/** Greedy word wrap. A single word longer than the width stays on one line. */
export function wrapText(text: string, width = CAPTION_WIDTH): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/** SRT timestamp, HH:MM:SS,mmm. Frame-grid times are fractional, so round to whole milliseconds. */
export function srtTime(ms: number): string {
  const total = Math.round(ms);
  const seconds = Math.floor(total / 1000);
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)},${pad(total % 1000, 3)}`;
}

/** Captions for timeline segments: each text shows from its voice start until the voice ends. */
export function captionsFrom(
  segments: Array<{ text: string; outStartMs: number; voiceMs: number }>,
  leadMs: number,
): Array<{ text: string; startMs: number; endMs: number }> {
  return segments.map((segment) => {
    const startMs = segment.outStartMs + leadMs;
    return { text: segment.text, startMs, endMs: startMs + segment.voiceMs };
  });
}

/** SRT text. Cues must run in order and must not overlap; anything else throws. */
export function buildSrt(entries: Array<{ text: string; startMs: number; endMs: number }>): string {
  let previousEnd = 0;
  return entries
    .map((entry, i) => {
      if (entry.startMs >= entry.endMs || entry.startMs < previousEnd) {
        throw new Error(`SRT cue ${i + 1} timing is not monotonic`);
      }
      previousEnd = entry.endMs;
      return `${i + 1}\n${srtTime(entry.startMs)} --> ${srtTime(entry.endMs)}\n${wrapText(entry.text).join("\n")}\n`;
    })
    .join("\n");
}

/** Chapter list for FFMETADATA and chapters.txt. */
export function chapterMetadata(chapters: Array<{ title: string; startMs: number; endMs: number }>): string {
  const escape = (value: string) => value.replace(/[=;#\\]/g, (c) => `\\${c}`).replace(/\n/g, " ");
  const body = chapters.flatMap((c) => [
    "[CHAPTER]",
    "TIMEBASE=1/1000",
    `START=${Math.round(c.startMs)}`,
    `END=${Math.round(c.endMs)}`,
    `title=${escape(c.title)}`,
  ]);
  return [";FFMETADATA1", ...body, ""].join("\n");
}

export function chapterList(chapters: Array<{ title: string; startMs: number }>): string {
  return chapters.map((c) => `${srtTime(c.startMs).replace(",", ".")} ${c.title}\n`).join("");
}
