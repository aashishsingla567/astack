---
name: web-ui
description: >
  Build or change web UI in libs/ui/web (@financialist/ui-web), advisor-portal,
  or user-portal: finding components, where new ones go, slot composition,
  import direction, Tailwind token traps, icons, stories, RHF forms, and modal
  draft state. Load before writing or editing web TSX.
---

# Web UI

Paths below are relative to `lib/src/javascript/`. The UI rules in
`lib/src/javascript/AGENTS.md` (icons, tokens, `cn`, no
classes in `constants.ts`) still apply and are not repeated here. ESLint
already bans raw `button`/`a`/`input`/`select`/`textarea`.

Building from a Figma link? Also load `figma-to-code`: it maps every Figma
colour, text style, spacing and radius value to the exact token.

Work through these steps in order.

## 1. Search before you write

Look for an existing piece, in this order, by component name and by visible
copy ("Clear all", "Apply", the filter label):

1. `libs/ui/web/src/index.ts` and the layer barrels under
   `libs/ui/web/src/components/` (`atoms`, `molecules`, `organisms`,
   `layouts`, `screens`, `wrappers`). Floating UI (dropdowns, modals,
   tooltips, filter chrome) is in `components/molecules/floating/`.
2. Kits: `libs/ui/web/src/kits/` (`action-plan`, `comms`, `connectors`,
   `data-views`, `financial-plan`, `rpq`).
3. RHF field adapters: `libs/ui/web/src/adapters/rhf/` (`InputField`,
   `DateInputField`, `TextAreaField`, `CurrencyIncomeField`, ...).
4. Hooks and helpers, before writing a hook or a util:
   `libs/ui/web/src/hooks/` (`@financialist/ui-web/hooks`: click outside,
   dropdown position, observers, breakpoints, sticky offsets, ...),
   `libs/ui/core/src/` (platform-agnostic logic shared with mobile),
   `libs/utils/core/src/` and `libs/utils/web/src/`. An app's own
   `src/hooks/` may already hold a copy; prefer the shared one.
5. App wrappers: `apps/<app>/src/components/Common/`.
6. The same feature in the other portal. Advisor-portal and user-portal often
   need the same UI; do not build a second copy.
7. Existing stories and call sites, to see how the piece is meant to be
   composed.

Then decide:

| Finding                              | Action                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| Close match                          | Compose it via props, slots or `children`. Do not copy its JSX.                   |
| Most of the way there                | Add an optional prop or slot to the shared piece; keep product chrome outside it. |
| Nothing fits                         | Build it in the narrowest place that fits (step 2).                               |
| Near-copy exists in the other portal | Extract to ui-web (component or kit) and point both apps at it.                   |

## 2. Where a new component goes

| What it is                                                        | Where                                                            |
| ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| Generic, no domain knowledge (Button, SearchInput, Tabs)          | `libs/ui/web/src/components/{atoms,molecules,organisms}/`        |
| Page structure / full shared page                                 | `components/layouts/`, `components/screens/`                     |
| Tied to one domain (goals, connectors, comms) but shared by apps  | `libs/ui/web/src/kits/<feature>/` (usually `components/` inside) |
| Platform-agnostic logic also used by mobile (no DOM, no Tailwind) | `libs/ui/core/src/`                                              |
| Used by one screen or one app only                                | Next to the feature in `apps/<app>/src/components/`              |

- Promote app code to ui-web when it has (or is about to get) a second
  consumer, or it is design-system look (shared filter/modal patterns). Keep
  spikes and true one-offs app-local.
- Components under `components/` do not fetch: no API clients, no app state.
  Data and callbacks arrive through props (type-only imports from
  `@financialist/data-access` are fine).
- New component layout: `PascalCase/` folder with `Name.tsx`, `index.ts`,
  `Name.stories.tsx`; export it from the layer's `index.ts`.
- There are no `templates/` or `patterns/` folders; do not create them.

## 3. Compose through slots, not variants

Dependency direction:

```
primitives (Button, SelectDropdown, Input, ResponsiveModal, ...)
  ^ composed by
chrome (triggers, panel headers/footers, kit wrappers)
  ^ composed by
app screens
```

- Lower never imports higher. A primitive must not import chrome, a kit or app
  code. Atoms do not import molecules; molecules do not import organisms or
  kits.
- Do not add a domain-only `variant` (for one screen family) to a primitive.
  Pass chrome in through a slot instead. Real slots that exist today:
  - `SelectDropdown`: `panelHeader`, `footer={(close) => ...}`, `children`
    as the trigger, `selectAll`, `mobileSheetHeader`.
  - Filter chrome built for those slots: `FilterDropdownTrigger`,
    `FilterDropdownPanelHeader`, `FilterDropdownPanelFooter`
    (`components/molecules/floating/FilterDropdown/`).
  - Multi-select rows: `SelectCheckboxMenuItem` / `SelectCheckboxButton` from
    `SelectDropdown/SelectCheckboxItem.tsx`, not a local checkbox + check icon.
  - `Dropdown`: `triggerContent`, `header`. `MoreFiltersDropdown`: `trigger`.
- Shared API changes are additive: optional props, slots, render props. No
  renames or removals without migrating every caller.
- Anything passed to a Radix `asChild` trigger (for example `Dropdown`'s
  `triggerContent`) must be a single element that forwards `ref` and spreads
  the rest props onto its DOM root. A component that drops them renders but
  never opens.

## 4. Imports inside ui-web

- Inside `libs/ui/web/src/components/` and the kits re-exported from the root
  (`data-views`, `rpq`), never import the bare `@financialist/ui-web`; it goes
  through `src/index.ts` and creates a cycle. Use a relative path or a deep
  alias such as `@financialist/ui-web/components/atoms/basic` or
  `@financialist/ui-web/utils/cn`. Some heavy-kit files import the root
  barrel; do not copy that.
- Heavy kits are not on the root barrel. Apps import them by subpath:
  `@financialist/ui-web/kits/financial-plan`, `.../kits/action-plan`,
  `.../kits/comms`, `.../kits/connectors`. A new kit that pulls a large
  dependency stays off `src/kits/index.ts` the same way.
- The same applies to heavy components: `LottieImage` is only at
  `@financialist/ui-web/LottieImage` (a `package.json` export), not in the atoms
  barrel. Do the same for anything pulling a large library.

## 5. Styling traps

Tokens come from `libs/ui/web/tailwind.config.ts` (loaded via `@config` in
`globals.css`). Several scales replace Tailwind's defaults, so default class
names silently generate no CSS:

- Font weight: `font-light` (400), `font-regular` (500), `font-semiBold`
  (600), `font-bold` (700), `font-extraBold` (900). `font-normal`,
  `font-medium`, `font-semibold`, `font-extrabold` and the other Tailwind
  weight names produce nothing; ESLint (`local-design/no-dead-font-weight`)
  rejects them and autofixes to the nearest weight in that scale.
- Radius: `rounded-xs` 2px, `sm` 4px, `md` 6px, `lg` 8px, `xl` 10px, `2xl`
  12px, `full`. Bare `rounded` and `rounded-3xl` and up produce nothing.
- Text sizes `text-body-sm/md/lg/xl` (10/12/14/16px) and `text-heading-*` set
  a line-height too. Swapping one in for `text-[12px]` can move tightly
  positioned text; check it.
- Replace an arbitrary value only with an exact token match. `h-[75px]` is not
  `h-20`; leave it arbitrary rather than snapping to the nearest class.
- Do not reach into a child's DOM with `[&_input]:`, `[&_label]:`, `[&>div]:`.
  Use the component's class hooks (`className`, `wrapperClassName`,
  `innerClassNames`, `labelClassName`, ...). A wrapper's `className` styles
  only that wrapper's box. If the hook you need is missing, add one (additive
  prop) to the shared component.
- `style={{ ... }}` only for values computed at runtime (a width from data).

## 6. Icons and illustrations

Small reusable glyphs go in `libs/icons/<category>/` and are imported from the
category barrel. Scene-style art is an illustration and lives with the app (or
in `libs/ui/web/src/assets/images/` when a ui-web component uses it). Details,
naming and the barrel export shape: [references/icons.md](references/icons.md).

## 7. Stories

Every new ui-web component gets a `Name.stories.tsx` beside it. Stories also
run as browser tests in `pnpm exec nx test ui/web`. Conventions (imports,
titles, test stories with `play`): [references/stories.md](references/stories.md).

## 8. Forms and modals

- Validate with a Yup schema in a `schema.ts` beside the form and
  `yupResolver`; do not pass `rules` to the RHF field adapters.
- Never show error styling without a visible, associated message.
- In an always-mounted modal, keep draft state in a child of
  `ResponsiveModal`, never in an effect that copies props into state.

Details and examples: [references/forms-and-modals.md](references/forms-and-modals.md).
Which overlay to use, autofill tokens, validation timing, feedback, motion and
browser support: the `web-platform` skill.

## Before you finish

- `pnpm exec nx lint ui/web` and `pnpm exec nx test ui/web` (unit specs plus
  story tests) when ui-web changed; `lint`/`test` for each touched app.
- Re-check: searched first, nothing copied, import direction holds, no
  domain variant on a primitive, API change is additive.
