---
name: figma-to-code
description: Implement or update UI from a Figma link (figma.com/design/…) in the web apps, libs/ui/web or the Expo app, mapping every Figma value to repo design tokens exactly. Load whenever a figma.com URL comes with a request to build, implement, match or fix UI.
---

# Figma to code

Turn a Figma frame into code that uses this repo's design tokens. The Tailwind config is the source of truth and its own documentation: map every Figma value to a token defined there, and when none matches exactly, ask the user before writing anything. Paths starting `apps/` or `libs/` are under `lib/src/javascript`.

## Where the tokens are

- Web colours: `libs/ui/web/src/styles/globals.css` (`@theme`; each `--color-tf-*` has its hex beside it as `--tf-*-hex-*`).
- Web text sizes, weights, radius, shadows and named sizes: `libs/ui/web/tailwind.config.ts`. Its comments explain the traps (the weight scale is not Tailwind's and not mobile's).
- Mobile (all kinds): `libs/ui/mobile/src/styles/theme.css`, loaded by `apps/mobile/tf-mobile/global.css`.
- Every token as Tailwind resolves it, colours as hex: `node lib/src/javascript/tooling/design-tokens/design-tokens.ts web|mobile` (JSON). Match values against this output.

## 1. Read the link

- `https://www.figma.com/design/<fileKey>/<name>?node-id=3050-4373` → node `3050:4373`. For `/design/<fileKey>/branch/<branchKey>/…` use the branch key.
- Platform: `web` for `apps/{advisor,user}-portal` and `libs/ui/web`; `mobile` for `apps/mobile/tf-mobile` and `libs/ui/mobile`. If the request does not say and the frame is phone-sized, ask.

## 2. Pull the design

With the Figma MCP tools (desktop server from the root `.mcp.json`, or the remote Figma connector; same tool names):

1. `get_metadata` on the node: structure and frame sizes. For a large page, drill into the child frames you build.
2. `get_variable_defs` on the node: every bound variable (colours, text styles, numbers).
3. `get_design_context` on the node: reference code and a screenshot. Its Tailwind is Figma's, not ours: treat every class in it as a raw value to map, never as code to copy.

## 3. Load the conventions

- Web: load the `web-ui` skill first. Reuse existing components (search before writing markup), follow its folder and composition rules.
- Mobile: use `@financialist/ui-mobile` components and the frontend `AGENTS.md` mobile rules.

## 4. Map every value

A value maps when a token has the same name or exactly the same value. Map everything first; collect every value that does not map.

- **Colour variable** → by name: `P/TF-<Name>/<step>` → `tf-<name>-<step>`, `N/Gray/<step>` → `tf-gray-<step>`, `N/White` or `Base/White` → `white`. If Figma's hex differs from the token's, use the token and say so in the report.
- **Raw colour** → the token with the same hex (case-insensitive). Never map by step number across palettes: Figma's palette pages number their steps differently from code.
- **Text** → the `text-<token>` with the same size and line height, plus the weight class with the same numeric weight. Figma's weight names (Regular, Medium, …) are not our class names; compare numbers (the design-tokens output gives each weight class's number; mobile weights are font files in `theme.css`).
- **Spacing and sizes** → px ÷ 4 as a quarter step: `16px` → `p-4`, `18px` → `gap-4.5`, `5px` → `w-1.25`, `1px` → `h-px`. Every whole pixel has a step. Use a named size (`w-modal`, `max-w-page`) when one fits.
- **Radius** → the `rounded-*` with the same px; `0` is `rounded-none`, 999px or more is `rounded-full`.
- **Shadow** → the named shadow for that purpose (`shadow-dropdown`, `shadow-tooltip`, …).
- **Icons and images** → `@financialist/icons/<category>` (see `libs/icons/README.md`); never paste SVG from Figma. Download image assets from the MCP's localhost URLs into the app's assets.

Before treating a value as unmatched, check the config for a comment next to the nearest token that records an earlier decision about it.

## 5. Ask about every unmatched value

Ask once, with every unmatched value in one list: the Figma value, where it is used, and the closest token you see. For each, the user chooses:

1. **Nearest token**: the one you propose, or another they name.
2. **Figma's exact value**: an arbitrary class such as `bg-[#48798f]` or `p-[13.5px]`.
3. **New token**: added to the Tailwind config, when the value belongs in the design system.

Never choose for the user. When an answer is a general rule (for example "Figma Body LG 14/18 always uses `text-body-lg`"), add it as a comment next to that token in the config, so the next agent finds it there instead of asking.

## 6. Build and check

1. Write the component with the mapped classes.
2. Run the project's lint: `pnpm exec nx run <project>:lint` from `lib/src/javascript`. On web it rejects an arbitrary value that has an exact token (`local-design/no-arbitrary-token-value`) and Tailwind class names that emit no CSS (`local-design/no-dead-font-weight`, `better-tailwindcss/no-unknown-classes`), with an autofix where one is exact.
3. Compare with the Figma screenshot: render the component in Storybook (`libs/ui/web`) or the app (use the `run` skill when available) and check spacing, type and colour side by side.

## 7. Report

End with a **Figma differences** section: one line per value that did not map exactly and the choice made (`#48798F → tf-blue-500 (nearest, user chose)`), or "Figma differences: none".
