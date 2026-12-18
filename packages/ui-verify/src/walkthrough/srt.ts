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

/** SRT timestamp, HH:MM:SS,mmm. */
export function srtTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)},${pad(ms % 1000, 3)}`;
}

export function buildSrt(entries: Array<{ text: string; startMs: number; endMs: number }>): string {
  return entries
    .map(
      (entry, i) =>
        `${i + 1}\n${srtTime(entry.startMs)} --> ${srtTime(entry.endMs)}\n${wrapText(entry.text).join("\n")}\n`,
    )
    .join("\n");
}

export interface SrtBlock {
  startMs: number;
  endMs: number;
  lines: string[];
}

const TIMING = /^(\d{2}):(\d{2}):(\d{2}),(\d{3}) --> (\d{2}):(\d{2}):(\d{2}),(\d{3})$/;

/** Parses the SRT this module writes. A malformed timing line throws. */
export function parseSrt(text: string): SrtBlock[] {
  const toMs = (h: string, m: string, s: string, f: string) =>
    ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(f);
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((block) => {
      const [, timing = "", ...lines] = block.split("\n");
      const match = TIMING.exec(timing);
      if (!match) throw new Error(`Malformed SRT timing line: ${timing}`);
      const [, h1 = "0", m1 = "0", s1 = "0", f1 = "0", h2 = "0", m2 = "0", s2 = "0", f2 = "0"] =
        match;
      return { startMs: toMs(h1, m1, s1, f1), endMs: toMs(h2, m2, s2, f2), lines };
    });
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
