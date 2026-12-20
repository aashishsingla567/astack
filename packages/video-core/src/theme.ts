import fs from "node:fs/promises";
import path from "node:path";
import { readJSON } from "automation-core/runtime";
import {
  boolean,
  check,
  optional,
  parse,
  positiveInteger,
  string,
  strictObject,
  type Infer,
} from "automation-core/schema";

const hexColor = check<string>((v, at) =>
  typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? null : `${at}: expected a #rrggbb colour`,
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
const font = check<string>((v, at) =>
  typeof v === "string" && !/^[a-z][\w+.-]*:/i.test(v) && /\.(woff2?|ttf|otf)$/i.test(v)
    ? null : `${at}: expected a local font file`,
);
export const themeSchema = strictObject({
  fonts: optional(strictObject({ heading: optional(font), body: optional(font) })),
  canvas: optional(canvasSchema),
  colors: optional(colorsSchema),
  title: optional(titleSchema),
  cursor: optional(strictObject({ visible: boolean })),
});

export type Canvas = Infer<typeof canvasSchema>;
export type Colors = Infer<typeof colorsSchema>;
export type TitleCard = Infer<typeof titleSchema>;

/** Dark defaults: system fonts, no network fetch. Each section replaces its default whole. */
export const defaultTheme: Theme = {
  cursor: { visible: true },
  fontCss: "",
  canvas: { width: 1280, height: 720, fps: 30 },
  colors: { background: "#0e121b", text: "#f7f9ff", accent: "#99c1ff", muted: "#b9c3d5" },
  title: { heading: "Walkthrough", durationMs: 2500 },
};

export interface Theme {
  fontCss: string;
  canvas: Canvas;
  colors: Colors;
  title: TitleCard;
  cursor: { visible: boolean };
}

/** Reads `<dir>/theme.json` when present and falls back to the dark theme when absent. */
export async function loadTheme(dir: string): Promise<Theme> {
  const raw = await readJSON(path.join(dir, "theme.json")).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw error;
  });
  const file = parse(themeSchema, raw, "theme.json");
  const { fonts, ...overrides } = file;
  let fontCss = "";
  for (const [role, fileName] of Object.entries(fonts ?? {})) {
    const bytes = await fs.readFile(path.resolve(dir, fileName));
    fontCss += `@font-face{font-family:walk-${role};src:url(data:font/${path.extname(fileName).slice(1)};base64,${bytes.toString("base64")})}`;
  }
  return { ...defaultTheme, ...overrides, fontCss };
}
