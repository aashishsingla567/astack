import { chromium } from "@playwright/test";
import type { Canvas } from "./theme.ts";

export interface Card {
  html: string;
  path: string;
}

/** Rasterize all overlays for an encode in one offline browser, including transparent callouts. */
export async function renderCards({ width, height }: Pick<Canvas, "width" | "height">, cards: Card[]) {
  if (!cards.length) return;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height }, offline: true });
    for (const card of cards) {
      await page.setContent(card.html);
      await page.screenshot({ path: card.path, omitBackground: true });
    }
  } finally {
    await browser.close();
  }
}
