# Stories (libs/ui/web)

Paths are relative to `lib/src/javascript/`. Storybook config is in
`libs/ui/web/.storybook/`; it picks up every `*.stories.tsx` under
`libs/ui/web/src/`. Run it with `pnpm exec nx storybook ui/web` (port 6600).

## Docs stories

- File: `Name.stories.tsx` next to `Name.tsx`.
- Import `Meta` / `StoryObj` from `@storybook/react-vite`. Not
  `@storybook/nextjs-vite`, even though that is the configured framework
  (`@storybook/react` is already a lint error).
- No `title` in the meta. The sidebar group comes from the folder
  (`components/atoms/...`, `kits/...`); if grouping looks wrong, move the
  file, do not set a title.
- No `tags: ["autodocs"]`; `preview.ts` sets it globally.
- Put a one-line description in `parameters.docs.description.component` and a
  short JSDoc comment above each story export.
- Cover the real states: `Default`, the variants or sizes, and whichever of
  disabled, loading, error and empty the component has. Use `render` with
  `useState` for controlled components.
- Compose stories from ui-web components (`Button`, `Label`, `Input`, ...),
  the same as app code.

```tsx
import type { Meta, StoryObj } from "@storybook/react-vite";

import { FileBadge } from "./FileBadge";

const meta: Meta<typeof FileBadge> = {
  component: FileBadge,
  parameters: {
    docs: { description: { component: "Clickable chip showing a file name." } },
  },
};

export default meta;
type Story = StoryObj<typeof FileBadge>;

/** Name only. */
export const Default: Story = { args: { fileName: "statement.pdf" } };
```

## Test stories

Browser-level behaviour (typing, keyboard, open/close) is tested with stories
that have a `play` function, using `expect`, `userEvent`, `within`, `waitFor`
and `fn` from `storybook/test`.

- File: `__tests__/Name.<scenario>.stories.tsx` beside the component, or
  `Name.interaction.stories.tsx`.
- These set an explicit `title` ending in `/Tests/<Scenario>` (for example
  `"Components/DateInput/Tests/Typing"`) so they sit apart from the docs
  stories.

All stories, docs and test, run headless in Chromium as the `storybook`
Vitest project: `pnpm exec nx test ui/web` runs them together with the
`*.spec.tsx` unit tests, and `pnpm exec nx test-storybook ui/web` runs only
the stories. A story that throws on render fails the suite.
