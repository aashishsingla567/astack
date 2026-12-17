# Icons and illustrations

Paths are relative to `lib/src/javascript/`.

## Icon or illustration?

- Icon: a small glyph that sits beside text or inside a control (chevrons,
  close, search, filter, edit, category glyphs, small brand marks). Goes in
  `libs/icons/<category>/`.
- Illustration: anything that behaves like an image (empty states, banners,
  onboarding scenes, backgrounds). Does not go in `libs/icons`.
  - Used by one app: that app's `public/` (for example
    `apps/user-portal/public/assets/...`, `apps/advisor-portal/public/images/...`),
    rendered as an image (`next/image` in app code).
  - Used by a ui-web component: `libs/ui/web/src/assets/images/<area>/`,
    exported from that folder's `index.ts` like `logos/`.

Classify every SVG from Figma; not every SVG is an icon.

## Find an existing icon first

A category is any `libs/icons` folder with an `index.ts` (`ui`, `arrow`,
`navigation`, `status`, `data-grid`, ...; `data-views` has none itself, only
its subfolders such as `data-views/goals`). The same shape can exist
in more than one category (`arrow-left.svg` is in both `arrow` and
`navigation`), so search all of them by file name before adding one.

## Adding an icon

1. Name the file in kebab-case after what it looks like, not where it is used:
   `calendar-call.svg`, not `callback-registered.svg`; `bell.svg`, not
   `notification.svg`.
2. Put it in the narrowest existing category. Create a new folder only when
   nothing fits, and give it an `index.ts`.
3. Export it from the category `index.ts` under both names, matching the
   existing lines:

   ```ts
   export { default as CalendarCall, default as CalendarCallIcon } from "./calendar-call.svg";
   ```

4. SVG source: keep the root `viewBox`, use `currentColor` for `fill`/`stroke`
   when the icon should be tintable, no `<style>` or embedded CSS, no
   framework props (`className`, `size`). Fixed colours are fine for brand
   marks.
5. `pnpm run optimize:svgs -- <file>...` normalises the files you touched
   (lint-staged also runs it on commit).

## Using an icon on web

```tsx
import { CloseIcon } from "@financialist/icons/ui";

<CloseIcon width={16} height={16} className="text-tf-gray-700" />;
```

Import from the category barrel, not the `.svg` file. Pass `width`/`height`
when size matters; colour comes from `className` via `currentColor`. For a raw
URL (rare), use `./file.svg?url`.
