import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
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

export function encodePng(image: Image): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  image.data.copy(png.data);
  return PNG.sync.write(png);
}

/** Copies a CSS-pixel rect out of an image taken at `scale` device pixels per CSS pixel. */
export function crop(image: Image, rect: CellRect, scale: number): Image | null {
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

/** Nearest-neighbour upscale, used when the renderer ran at a lower DPR than the page. */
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

/** Share of pixels that differ (pixelmatch threshold 0.1, anti-aliasing ignored). */
export function diffRatio(real: Image, replay: Image): number {
  if (real.width !== replay.width || real.height !== replay.height) return 1;
  const diff = pixelmatch(real.data, replay.data, null, real.width, real.height, {
    threshold: 0.1,
    includeAA: false,
  });
  return diff / (real.width * real.height);
}

/** Highest diff ratio a cell may show and still pass, by class. */
export const passRatio = { static: 0.005, data: 0.005, temporal: 0.02 } as const;
/** Temporal cells may match a replay frame up to this many milliseconds before the probe. */
export const lagWindowMs = 250;
/** At most this many candidate offsets are rendered per temporal probe. */
export const maxCandidates = 6;
