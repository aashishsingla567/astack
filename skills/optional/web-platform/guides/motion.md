---
name: motion
description: Animate only what helps, respect the OS reduced-motion setting, and keep animations cheap - transform and opacity, no endless motion.
inspired-by:
  - motion
  - physics-based-easing
  - animate-to-from-top-layer
  - animate-to-intrinsic-sizes
owners:
  - apps/user-portal/src/components/Data/DataSidebar/index.tsx
  - libs/ui/web/src/components/molecules/navigation/Accordion
---

# Motion

## When

Adding `transition-*`, `animate-*`, `duration-*`, `@keyframes`, Lottie, or a
JS-driven animation.

## Use our primitive

- Radix-based overlays animate open and close already; don't add a second
  animation on top (see [overlays](overlays.md)).
- Collapsing sections: `AccordionWithRenderProps`
  (`libs/ui/web/src/components/molecules/navigation/Accordion`) uses the
  `grid-rows-[0fr]` → `grid-rows-[1fr]` trick, which animates height without
  measuring, and turns the transition off under reduced motion
  (`motion-reduce:transition-none`). Reuse it instead of `max-height` hacks.
- A worked example of reduced-motion-aware classes:
  `apps/user-portal/src/components/Data/DataSidebar/index.tsx`.

## DO

- Prefix movement with `motion-safe:` (`motion-safe:transition-transform
motion-safe:duration-150`), or add `motion-reduce:transition-none` /
  `motion-reduce:animate-none` next to an existing animation. Colour and
  opacity fades may stay; slides, scales, parallax and spins must stop.
- Animate `transform` and `opacity`. They run on the compositor; `width`,
  `height`, `top`, `left` and `margin` re-layout the page every frame.
- Keep UI transitions short: 150–250 ms for hover and small state changes,
  up to about 300 ms for panels.
- Stop animations that the user cannot see (`IntersectionObserver` through
  `useIntersectionObserver` from `@financialist/ui-web/hooks`).

## DON'T

- Don't run an animation forever, except a loading indicator that is removed
  when loading ends. Endless pulses keep the GPU busy and distract.
- Don't animate layout properties to fake a height animation
  (`max-h-[9999px]` transitions).
- Don't autoplay Lottie with motion for decoration when the user has reduced
  motion on; show its first frame instead.
- Don't make information depend on an animation finishing.

## Browser support

`prefers-reduced-motion` and the Tailwind `motion-*` variants are on our
floor. `@starting-style` is an enhancement only (the element appears without
an entry animation where unsupported). `interpolate-size` / `calc-size()` are
not on the floor; use the grid-rows trick.

## Checks

- macOS: System Settings → Accessibility → Display → Reduce motion. Nothing
  slides, scales or spins (except loaders); the UI still works.
- Chrome DevTools → Performance: no layout or paint on every frame while the
  animation runs.
