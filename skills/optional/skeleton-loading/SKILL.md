---
name: skeleton-loading
description: >
  Organize route and in-page loading skeletons for advisor-portal and user-portal.
  Use when adding or editing loading.tsx, Suspense fallbacks, *Skeleton* components,
  isPending/isFetching placeholders, or layout chrome that affects skeleton alignment.
---

# Skeleton loading

Load this skill before any skeleton, `loading.tsx`, or loading-placeholder work in `apps/advisor-portal`, `apps/user-portal`, or `libs/ui/web`.

## North star

Skeletons are **layout ghosts**: shared live shells + `SkeletonBar` / `SkeletonInput` / `SkeletonButton` / `SkeletonText`.

- **No product copy** in skeleton files — no field labels, metric names, tab strings, form titles, `labels: [...]`, or `SKELETON_FIELDS`.
- **Sync = shared React shells** — compose the same shells as live UI; do not maintain registry/inventory files.
- Golden example: `Clients/Table/ClientRow.skeleton.tsx` (shell + bars only).

```tsx
<ClientDesktopRowShell>
  <SkeletonBar className="size-6" />
  <SkeletonText lines={2} />
  <SkeletonBar className="h-4 w-20" />
</ClientDesktopRowShell>
```

One granular skeleton serves **both** route `loading.tsx` and in-page loading (infinite scroll, Suspense, `isPending`).

## Core rule: shared shells, not shared classNames

Structural chrome (page shells, section wrappers, list containers, card borders) lives in **React components** that both live UI and skeletons import.

```tsx
<FPSectionShell header={<HeaderSkeleton />} contentClassName="...">
  <SkeletonBar />
</FPSectionShell>
```

If a skeleton needs a wrapper className that also exists in live UI, **extract or reuse a shell first**. Never export structural class-name constants; never duplicate structural class strings; never add `layout.ts`.

Prefer composing existing live shells (`FPSectionShell`, `DataViewSectionShell`, `Client*Shell`, `DashboardShell`) with placeholder children.

## What goes in a skeleton

| Leaf in live UI                           | In skeleton                                      |
| ----------------------------------------- | ------------------------------------------------ |
| Dynamic value / fetched text              | `SkeletonBar` / `SkeletonText` sized to the leaf |
| Product label / metric name / field title | `SkeletonBar` (never the real string)            |
| Form input / button                       | `SkeletonInput` / `SkeletonButton`               |
| Layout chrome owned by a shared shell     | Compose the shell (shell may own its own chrome) |
| Avatar only if live has an avatar         | `SkeletonAvatar`                                 |

Counts come from **shape** (`rows={6}`, `fieldCounts={[8,12]}`), not from copying copy.

**Forbidden:** `labels: ["Occupation", ...]`, per-form `SKELETON_FIELDS` with string labels, dashboard `dummyCols` metric names, FP section skeletons that render `"Total income"` as text.

## Discover first

1. Open the live component the skeleton replaces — note layout structure and leaf sizes.
2. Search for co-located `*.skeleton.tsx` and existing shell/wrapper components.
3. Use `@financialist/ui-web` atoms only — never raw `animate-pulse` or local `SkeletonLine`.
4. Check sibling app (AP ↔ UP) for the same feature pattern.

## Placement

| Kind              | Location                                  | Example                        |
| ----------------- | ----------------------------------------- | ------------------------------ |
| Atoms             | `@financialist/ui-web` feedback           | `SkeletonBar`                  |
| Shell             | Co-located with live or `*.shell.tsx`     | `ClientDesktopRowShell`        |
| Granular skeleton | `ComponentName.skeleton.tsx` next to live | `Table/ClientRow.skeleton.tsx` |
| Route shell       | Thin `loading.tsx` → import skeleton only | `goals/loading.tsx`            |

Export name: `ComponentNameSkeleton`.

**Do not** add `layout.ts`, `Widgets/skeletons/`, or new `feature/skeleton/` barrels. Prefer co-location over barrels; flatten barrels when touching those files. **Do not** inline `SkeletonBar` trees in `loading.tsx`.

## Granularity

Split at the same boundaries as loading states:

- Row / card / list item → infinite scroll, list refetch
- Header / toolbar / filters → filter remounts
- Section / panel → Suspense or section `isPending`
- Page composition → full-route `loading.tsx` only

Route `loading.tsx` must match the **same page tree** as the hydrated route.

## Anti-drift

1. Live and `*.skeleton.tsx` both compose the same shell components.
2. Shells own structural wrappers; skeletons fill slots with ui-web atoms only.
3. Prefer `flex flex-1 flex-col` over `min-h-[calc(100vh-…)]`.
4. Skeleton surface matches the real layout (e.g. `bg-tf-gray-25`).
5. Route `loading.tsx` and runtime loading use the **same** granular pieces.
6. Catch-all segment `loading.tsx` must not reuse a feature-specific skeleton.

## Anti-shift (no double chrome)

1. One padding owner: layout + shells. Incremental mounts add no extra `p*`/`m*`/`gap*` unless live has the same.
2. Infinite-scroll / `isPending` placeholders mount in the **same container** as loaded rows.
3. If a parent layout owns title/tabs/sidebar, the route skeleton fills the **content slot only**.

### Financial Plan (and similar tabbed chrome)

Do **not** hit every nail with a full-widget skeleton.

| Load kind                                              | Correct UX                                                                                                                                                                                               |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First entry to `/plan`                                 | `plan/loading.tsx` may use `PlanWidgetSkeleton` (header + tabs + section)                                                                                                                                |
| Sibling tab navigation                                 | **No** tab-level `loading.tsx` that re-skeletons header/tabs. Prefer no leaf `loading.tsx` so the previous tab stays until the next page mounts; then only the **section body** shows `*SectionSkeleton` |
| In-widget section fetch                                | Keep live `Header` + `PlanTabNavigation`; skeleton **only** the content slot                                                                                                                             |
| Header controls (snapshot, members, currency, toggles) | Use each control’s own loading / empty state — never unmount the FP chrome for those                                                                                                                     |
| Background refetch                                     | Keep showing previous section data (`isLoading` / no data only — **not** `isRefetching`)                                                                                                                 |

`PlanSectionWrapper` must not early-return `PlanWidgetSkeleton` for section `isLoading` / `isRefetching`. Full-widget skeleton is for chrome bootstrap only (e.g. snapshot validation before header can render).

## Route vs runtime

| Pattern                         | Use                                        |
| ------------------------------- | ------------------------------------------ |
| Structural skeleton             | Content routes with known layout           |
| `LogoLoading` / `ScreenLoading` | Root `app/loading.tsx`, logout, OAuth only |
| Spinner                         | Button / mutation / generate actions       |

Never: structural skeleton on navigation + spinner on refetch for the same section.

### Layout / role gates

Guards must **not** replace `children` with `LogoLoading` while auth loads. Prefer `null` while unresolved; `redirect()` synchronously when unauthorized.

## Checklist before merge

- [ ] Co-located `*.skeleton.tsx` (no new barrels)
- [ ] Live + skeleton compose the **same shells**
- [ ] No product copy / label configs / `SKELETON_FIELDS`
- [ ] ui-web `Skeleton*` atoms only
- [ ] Thin `loading.tsx`; same pieces for route + in-page
- [ ] Surface matches real layout; no double chrome
- [ ] No LogoLoading on structure-rich content routes
- [ ] No generic skeleton shared across unrelated views

## Do not

- Product strings or label/field config tables in skeletons
- One generic skeleton across unrelated views
- `layout.ts` or exported `*ClassName` layout constants
- `Widgets/skeletons/` or new `feature/skeleton/` barrels
- LogoLoading for structure-rich content routes or role gates
- Invented leaf kinds (avatar, `rounded-full` pill) not in live UI
- Approximate generic form/page skeletons for concrete live views
