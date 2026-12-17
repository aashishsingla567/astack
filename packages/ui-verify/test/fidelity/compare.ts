import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { DEFAULT_FPS } from "../../src/render/frames.ts";
import type { CellRect } from "./capture.ts";

export interface Image {
  width: number;
  height: number;
  data: Buffer;
}

export function decodePng(bytes: Buffer): Image {
  const png = PNG.sync.read(bytes);
  if (png.data.length !== png.width * png.height * 4) {
    throw new Error(`PNG decoded to ${png.data.length} bytes for ${png.width}x${png.height} RGBA`);
  }
  return { width: png.width, height: png.height, data: png.data };
}

/** Copies a CSS-pixel rect out of an image taken at `scale` device pixels per CSS pixel. */
export function crop(image: Image, rect: Pick<CellRect, "x" | "y" | "width" | "height">, scale: number): Image | null {
  const x = Math.round(rect.x * scale);
  const y = Math.round(rect.y * scale);
  const width = Math.round(rect.width * scale);
  const height = Math.round(rect.height * scale);
  if (x + width > image.width || y + height > image.height || width < 1 || height < 1) {
    return null;
  }
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    const from = ((y + row) * image.width + x) * 4;
    image.data.copy(data, row * width * 4, from, from + width * 4);
  }
  return { width, height, data };
}

/** Nearest-neighbour upscale. Used only for the DPR-2 sharpness (blur) metric. */
export function upscale(image: Image, factor: number): Image {
  if (factor === 1) return image;
  const width = Math.round(image.width * factor);
  const height = Math.round(image.height * factor);
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(image.height - 1, Math.floor(y / factor));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(image.width - 1, Math.floor(x / factor));
      image.data.copy(data, (y * width + x) * 4, (sy * image.width + sx) * 4, (sy * image.width + sx) * 4 + 4);
    }
  }
  return { width, height, data };
}

/**
 * Box-filter downsample by an integer factor. The DPR-2 verdict compares the real page
 * brought down to the replay's DPR, so it measures content rather than sharpness.
 */
export function downsample(image: Image, factor: number): Image {
  if (factor === 1) return image;
  const width = Math.floor(image.width / factor);
  const height = Math.floor(image.height / factor);
  const data = Buffer.alloc(width * height * 4);
  const area = factor * factor;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let channel = 0; channel < 4; channel++) {
        let sum = 0;
        for (let dy = 0; dy < factor; dy++) {
          for (let dx = 0; dx < factor; dx++) {
            sum += image.data[((y * factor + dy) * image.width + x * factor + dx) * 4 + channel] ?? 0;
          }
        }
        data[(y * width + x) * 4 + channel] = Math.round(sum / area);
      }
    }
  }
  return { width, height, data };
}

/**
 * pixelmatch settings. Text and data cells use a lower colour threshold and count
 * anti-aliased pixels, because a wrong character differs mostly in anti-aliased edges.
 */
export const matchSettings = {
  loose: { threshold: 0.1, includeAA: false },
  strict: { threshold: 0.05, includeAA: true },
} as const;
export type MatchMode = keyof typeof matchSettings;

/** Share of pixels that differ. */
export function diffRatio(real: Image, replay: Image, mode: MatchMode): number {
  if (real.width !== replay.width || real.height !== replay.height) return 1;
  const diff = pixelmatch(real.data, replay.data, null, real.width, real.height, matchSettings[mode]);
  return diff / (real.width * real.height);
}

/** Highest diff ratio a cell may show and still pass, by class, measured over its content element. */
export const passRatio = { static: 0.005, data: 0.005, temporal: 0.005 } as const;
/** The replay cursor may sit at most this many CSS pixels from the real pointer. */
export const pointerTolerancePx = 3;
/**
 * Temporal cells may match a replay frame up to one frame of the MP4 path before the probe
 * (`DEFAULT_FPS` frames per second, `src/render/frames.ts`), because a video frame shows that late.
 */
export const lagWindowMs = Math.round(1000 / DEFAULT_FPS);
/** At most this many candidate offsets are rendered per temporal probe. */
export const maxCandidates = 6;
/**
 * A passing cell's largest `lagMs` may exceed its baseline by one 60 Hz display frame, the
 * spacing of requestAnimationFrame-driven events: on a slower host the probe frame can miss
 * by one frame while the frame before it matches.
 */
export const lagToleranceMs = Math.ceil(1000 / 60);
/**
 * Highest loose-mode diff between a DPR-2 real cell box-filtered down to DPR 1 and the
 * DPR-1 real cell of the same probe, for cells whose DPR-2 verdict uses the DPR-1 capture.
 * The same text differs this way only from rasterising at two scales: under 5% on most
 * cells, and up to 10.9% where the crop is tight around bold 20 px text (navigation
 * nav-first). Content that changes with DPR, such as another word or image, measures more;
 * a single changed glyph can stay inside the margin.
 */
export const dprReferenceMargin = 0.15;
/**
 * A page may record up to this share more bytes than the largest of its baseline runs.
 * How many animation frames land between probes varies with host speed.
 */
export const bytesTolerance = 0.5;

/**
 * Ratchet tolerance: a known-gap measurement may rise by the larger of an absolute step
 * (half a percentage point of diff, or 2 px of cursor distance) and 25% of its baseline.
 */
export const ratchet = { diffStep: 0.005, pointerStepPx: 2, relative: 0.25 } as const;
export function ratchetBound(baseline: number, metric: "pixels" | "blur" | "cursor"): number {
  const step = metric === "cursor" ? ratchet.pointerStepPx : ratchet.diffStep;
  return baseline + Math.max(step, baseline * ratchet.relative);
}
