import fs from "node:fs/promises";
import path from "node:path";
import { readJSON } from "../core.ts";
import {
  boolean,
  check,
  optional,
  parse,
  positiveInteger,
  string,
  strictObject,
  type Infer,
} from "../schema.ts";

const hexColor = check<string>((v, at) =>
  typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? null : `${at}: expected a #rrggbb colour`,
);
const localPath = check<string>((v, at) =>
  typeof v === "string" && v !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(v)
    ? null
    : `${at}: expected a local file path`,
);

const evenPositiveInteger = check<number>((v, at) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v % 2 === 0
    ? null
    : `${at}: expected an even positive integer (H.264 needs even sides)`,
);
const canvasSchema = strictObject({
  width: evenPositiveInteger,
  height: evenPositiveInteger,
  fps: positiveInteger,
});
const colorsSchema = strictObject({
  background: hexColor,
  text: hexColor,
  accent: hexColor,
  muted: hexColor,
});
const titleSchema = strictObject({
  eyebrow: optional(string),
  heading: string,
  subheading: optional(string),
  durationMs: positiveInteger,
});
export const themeSchema = strictObject({
  canvas: optional(canvasSchema),
  colors: optional(colorsSchema),
  title: optional(titleSchema),
  cursor: optional(strictObject({ visible: boolean })),
  fonts: optional(strictObject({ heading: optional(localPath), body: optional(localPath) })),
  logo: optional(localPath),
});

export type Canvas = Infer<typeof canvasSchema>;
export type Colors = Infer<typeof colorsSchema>;
export type TitleCard = Infer<typeof titleSchema>;

/** Neutral defaults: system fonts, no network fetch. Each section replaces its default whole. */
const DEFAULTS = {
  canvas: { width: 1280, height: 720, fps: 30 },
  colors: { background: "#ffffff", text: "#111827", accent: "#2563eb", muted: "#6b7280" },
  title: { heading: "Walkthrough", durationMs: 2500 },
};

export interface Theme {
  canvas: Canvas;
  colors: Colors;
  title: TitleCard;
  cursor: { visible: boolean };
  /** @font-face rules with the font files embedded as data URLs. */
  fontCss: string;
  logoUrl: string | null;
}

const FONT_TYPES: Record<string, string> = {
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};
const LOGO_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

async function dataUrl(
  dir: string,
  file: string,
  types: Record<string, string>,
  what: string,
): Promise<string> {
  const mime = types[path.extname(file).toLowerCase()];
  if (mime === undefined) {
    throw new Error(`${what} ${file} must be one of ${Object.keys(types).join(", ")}`);
  }
  const bytes = await fs.readFile(path.resolve(dir, file));
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

/** Reads `<dir>/theme.json` when present and falls back to the neutral theme when absent. */
export async function loadTheme(dir: string): Promise<Theme> {
  const raw = await readJSON(path.join(dir, "theme.json")).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw error;
  });
  const file = parse(themeSchema, raw, "theme.json");
  const fonts = file.fonts ?? {};
  const fontSpecs: Array<[string, string | undefined]> = [
    ["walkthrough-heading", fonts.heading],
    ["walkthrough-body", fonts.body],
  ];
  let fontCss = "";
  for (const [family, font] of fontSpecs) {
    if (font === undefined) continue;
    const src = await dataUrl(dir, font, FONT_TYPES, "font");
    fontCss += `@font-face{font-family:"${family}";src:url("${src}")}`;
  }
  return {
    canvas: file.canvas ?? DEFAULTS.canvas,
    colors: file.colors ?? DEFAULTS.colors,
    title: file.title ?? DEFAULTS.title,
    cursor: file.cursor ?? { visible: true },
    fontCss,
    logoUrl:
      file.logo === undefined ? null : await dataUrl(dir, file.logo, LOGO_TYPES, "logo"),
  };
}

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);

function overlayCss(theme: Theme): string {
  const { background, text, accent, muted } = theme.colors;
  return (
    `<style>${theme.fontCss}` +
    `.ww{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.5em;padding:6vh 8vw;box-sizing:border-box;background:${background};color:${text};font-family:"walkthrough-body",system-ui,sans-serif;text-align:center}` +
    `.ww h1{font-family:"walkthrough-heading",system-ui,sans-serif;font-size:4.5vw;margin:0}` +
    `.ww p{margin:0;font-size:2vw;color:${muted}}` +
    `.ww .eyebrow{color:${accent};font-size:1.6vw;letter-spacing:.12em;text-transform:uppercase}` +
    `.ww img{max-height:12vh;max-width:40vw}` +
    `.ww-key{position:fixed;left:50%;bottom:12%;transform:translateX(-50%);z-index:2147483647;padding:.3em .7em;border:3px solid ${accent};border-radius:.3em;background:${background};color:${text};font:600 3.2vw system-ui,sans-serif}` +
    `</style>`
  );
}

/** Title card HTML. Every text value is escaped; colours come from validated hex values. */
export function titleCardHtml(theme: Theme): string {
  const { title } = theme;
  const logo = theme.logoUrl === null ? "" : `<img src="${theme.logoUrl}" alt="">`;
  const eyebrow =
    title.eyebrow === undefined ? "" : `<p class="eyebrow">${escapeHtml(title.eyebrow)}</p>`;
  const sub = title.subheading === undefined ? "" : `<p>${escapeHtml(title.subheading)}</p>`;
  return `${overlayCss(theme)}<div class="ww">${logo}${eyebrow}<h1>${escapeHtml(title.heading)}</h1>${sub}</div>`;
}

export function keycapHtml(theme: Theme, label: string): string {
  return `${overlayCss(theme)}<div class="ww-key">${escapeHtml(label)}</div>`;
}
