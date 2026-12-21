import type { Page } from "@playwright/test";
import type { Callout } from "./script.ts";
import { defaultTheme, type Theme } from "./theme.ts";

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);

export function actionStyle({ colors }: Theme = defaultTheme) {
  return {
    highlight: `outline:3px solid ${colors.accent};border-radius:6px;box-shadow:0 0 0 5px #0e121baa`,
    // Playwright's default title prints the test locator over the recording.
    title: "display:none",
  };
}

export function titleCardHtml(theme: Theme, title = theme.title): string {
  const { background, text, accent, muted } = theme.colors;
  return `<style>${theme.fontCss}
    .ww{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1vw;padding:6vh 8vw;background:${background};color:${text};font-family:walk-body,"Segoe UI",Lato,"Helvetica Neue",Arial,sans-serif;text-align:center;overflow-wrap:anywhere}
    .ww h1{font:700 4.5vw/1.1 walk-heading,"Segoe UI",Lato,"Helvetica Neue",Arial,sans-serif;margin:0;text-wrap:balance;max-width:100%}
    .ww p{margin:0;font-size:2vw;color:${muted}}
    .ww .eyebrow{color:${accent};font-size:1.6vw;letter-spacing:.12em;text-transform:uppercase}
  </style><div class="ww">
    ${title.eyebrow ? `<p class="eyebrow">${escapeHtml(title.eyebrow)}</p>` : ""}
    <h1>${escapeHtml(title.heading)}</h1>
    ${title.subheading ? `<p>${escapeHtml(title.subheading)}</p>` : ""}
  </div>`;
}

function pointer(theme: Theme, { x, y }: NonNullable<Callout["point"]>, label: string) {
  const right = x < 0.5;
  const position = `${right ? "left" : "right"}:${100 * (right ? x : 1 - x)}%;top:${y * 100}%`;
  const shift = y < 0.12 ? 50 : y > 0.88 ? -50 : 0;
  const arrow = `<svg viewBox="0 0 80 34" style="width:6vw;flex:none;transform:scaleX(${right ? 1 : -1});filter:drop-shadow(0 1px 2px #0009)">
    <path d="M77 17H5m14-13L5 17l14 13" stroke="${theme.colors.accent}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
  </svg>`;
  return `<div class="pointer" style="${position};flex-direction:${right ? "row" : "row-reverse"}">
    ${arrow}${label ? `<div class="plate" style="transform:translateY(${shift}%)">${label}</div>` : ""}
  </div>`;
}

export function calloutHtml(theme: Theme, { label, highlight: box, keys, point }: Callout): string {
  const { background, text, accent, muted } = theme.colors;
  const note = escapeHtml(label ?? "");
  const rect = box ? `<div style="position:fixed;left:${100 * box.x}%;top:${100 * box.y}%;width:${100 * box.width}%;height:${100 * box.height}%;${actionStyle(theme).highlight}"></div>` : "";
  const arrow = point ? pointer(theme, point, keys ? "" : note) : "";
  const caps = keys?.map((k) => `<kbd>${k === "." ? "<i></i>" : escapeHtml(k)}</kbd>`).join("<b>+</b>");
  const content = caps ? `<div class="keys">${caps}</div>${note ? `<span>${note}</span>` : ""}` : point ? "" : note;
  const edge = box && box.y + box.height > 0.75 && !keys ? "top" : "bottom";
  return `<style>${theme.fontCss}
    .plate,.pointer,.keys{display:flex;align-items:center}
    .plate{gap:.75em;padding:.55em .85em;box-sizing:border-box;border-radius:.85em;border:1px solid ${muted}55;
      background:${background}fa;color:${text};box-shadow:0 .5em 1.5em #0005,0 .1em .3em #0003;
      font:600 1.6vw/1.25 walk-body,"Segoe UI",Lato,"Helvetica Neue",Arial,sans-serif;overflow-wrap:anywhere}
    .pointer,.dock{position:fixed;z-index:2147483647;width:max-content}
    .pointer{max-width:47%;gap:.35vw;transform:translateY(-50%)}
    .pointer .plate{color:${accent};border-color:${accent}80}
    .dock{left:50%;transform:translateX(-50%);max-width:92%;${edge}:${keys ? 4 : 10}%}
    .keys{gap:.45em;flex-wrap:wrap;justify-content:center}
    .keys b,.plate span{color:${muted}}
    .keys kbd{display:grid;white-space:nowrap;place-items:center;box-sizing:border-box;min-width:2.23em;height:2.15em;padding:0 .6em;
      border:.06em solid ${muted}88;border-bottom-width:.18em;border-radius:.43em;font:inherit;font-size:1.23em;
      background:linear-gradient(${text}25,${text}0d);box-shadow:0 .08em .14em #0006;letter-spacing:.01em}
    .keys i{width:.35em;height:.35em;border-radius:50%;background:currentColor;align-self:end;margin-bottom:.45em}
  </style>${rect}${arrow}${content ? `<div class="plate dock">${content}</div>` : ""}`;
}

export interface PressOptions {
  display?: string;
  note?: string;
}

const names: Record<string, string> = {
  Control: "Ctrl", Meta: "⌘", Escape: "Esc", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
};

/** Show keycaps only for explicit shortcuts. */
export async function pressKey(
  page: Page, chord: string, options: PressOptions = {}, theme = defaultTheme,
  onPress?: (label: string) => void,
) {
  const keys = (options.display ?? chord).split(/\s*\+(?=.)\s*/).map((key) =>
    Object.hasOwn(names, key) ? names[key] ?? key : key.length === 1 ? key.toUpperCase() : key,
  );
  const overlay = await page.screencast.showOverlay(calloutHtml(theme, { keys, label: options.note }));
  try {
    onPress?.(keys.join(" + "));
    await page.keyboard.press(chord);
    await new Promise((resolve) => setTimeout(resolve, 1200));
  } finally {
    await overlay.dispose();
  }
}
