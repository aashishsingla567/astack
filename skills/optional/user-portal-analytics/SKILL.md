---
name: user-portal-analytics
description: >
  Add, change, or version PostHog analytics in user-portal (web).
  Use when adding events, button clicks, pageviews, flow scopes, bumping
  flow_version, wiring track* helpers, or updating analytics docs/catalog.
---

# User Portal Analytics

Procedures for `apps/user-portal/src/analytics/`. Read architecture in `docs/analytics/user-portal-analytics-guide.md`. Update tables in `docs/analytics/user-portal-analytics-catalog.md`. ADR: `docs/adr/0010-user-portal-flow-scoped-analytics-versioning.md`.

See [references/events.md](references/events.md) for the flow-selection table, code templates, checklists, and common mistakes.

## Non-negotiable rules

1. **Never** call `Analytics.event` / `Analytics.buttonClick` from components, hooks, or app code — only from `src/analytics/**`.
2. **Never** hand-spread `{ flow }` or `{ flow_version }` in call sites — use `track*` helpers; stamping is automatic via `getFlowStamp()`.
3. **Never** suffix event names with version (`_v2`) — use `flow` + `flow_version` properties.
4. **Never** stamp login events with `flow: onboarding`. Auth and onboarding are separate journeys.
5. **Never** use `posthog.register` for flow membership.
6. **Never** add runtime stamping in `before_send` (ChunkLoadError filter only).
7. Import trackers from `@/analytics` barrel only.
8. After any analytics change: run typecheck + contract tests (see Verification).

## Key files

| File                          | Role                                                               |
| ----------------------------- | ------------------------------------------------------------------ |
| `flowVersions.ts`             | `ANALYTICS_FLOWS_VERSIONS`, `AnalyticsFlowScope`, `getFlowStamp()` |
| `createFlowAnalytics.ts`      | Factory — merges `getFlowStamp(flow)` into every event/button      |
| `pageViews.ts`                | `RoutePageNameMap`, `getAnalyticsFlowForPath`, pageview helpers    |
| `flows/<flow>/events.ts`      | Registry + `{flow}Analytics` factory                               |
| `flows/<flow>/*.analytics.ts` | `track*` helpers                                                   |
| `index.ts`                    | Re-export all public trackers                                      |
| `analytics.contract.spec.ts`  | CI guards for stamps and path→flow                                 |
| `eslint.config.ts`            | Blocks `Analytics` imports outside analytics folder                |

## Flow registry

Every flow scope must exist in `ANALYTICS_FLOWS_VERSIONS` (`auth`, `onboarding: "2.0"`, `profile`, `invites`, `asset_connectors`, `dashboard`, `data_views` — all `null` except `onboarding`):

- `null` = events/pageviews get `{ flow: "<name>" }` only.
- `"x.y"` = events/pageviews get `{ flow, flow_version: "x.y" }`.
- `getFlowStamp()` is the **only** place that implements this branch.

---

## Procedure: Add a new event (existing flow)

1. **Choose the correct flow** (`auth`, `onboarding`, `profile`, `invites`, `asset_connectors`, `dashboard`, `data_views`). If unsure, check `getAnalyticsFlowForPath()` in `pageViews.ts`, the flow table in [references/events.md](references/events.md), and the ADR auth ≠ onboarding rule.
2. **Register the event name** in `flows/<flow>/events.ts` under `{FLOW}_EVENTS` (for `onboarding`, use nested groups `BASIC`, `CONFIRM`, or `CALL_SCHEDULING` in `ONBOARDING_EVENTS`). Naming: snake_case strings; past tense for completed actions (`*_updated`, `*_failed`); `*_requested` / `*_verified` for OTP flows.
3. **Implement tracker** in the flow's `*.analytics.ts` using `{flow}Analytics.event(...)` or `.buttonClick(...)`, not `Analytics.event`.
4. **Export from barrel** (`flows/<flow>/index.ts` and root `analytics/index.ts`).
5. **Wire call site** by importing `track*` from `@/analytics`; wire both success and failure paths when applicable.
6. **Update catalog** by adding a row to `docs/analytics/user-portal-analytics-catalog.md` under the correct flow section.
7. **Add contract test** in `analytics.contract.spec.ts` when stamp or payload shape matters (assert `flow_version` is `undefined` for unversioned flows and `"2.0"` for `onboarding`).
8. **Verify** with typecheck and contract tests (see Verification below).

---

## Procedure: Add a button click

Same as adding a new event, except:

1. Add to `{FLOW}_BUTTONS` in `events.ts` (value = `button_name` sent to PostHog). Onboarding buttons live under `ONBOARDING_BUTTONS.CALL_SCHEDULING`.
2. Tracker uses `{flow}Analytics.buttonClick(BUTTON_KEY, props?)`.
3. Document in catalog **Button clicks** table.

---

## Procedure: Change an existing event (rename or props)

1. **Prefer additive props** over renames (preserves PostHog history).
2. If renaming an event string: update the registry, all trackers, the catalog, and note in the PR for dashboard updates.
3. If changing required props: treat as a **major version bump** for that flow (see below).
4. Update contract tests if they assert old names or props.

---

## Procedure: Bump or initialize flow version

Read ADR 0010 rules:

- **Minor** (`2.0` → `2.1`): new events/props; same funnel steps/order.
- **Major** (`2.x` → `3.0`): steps removed/reordered, semantic changes, breaking prop changes.
- **First-time versioning** (e.g. `invites: null` → `"1.0"`): change the single entry in `flowVersions.ts`, update the catalog version column, and add a contract test asserting `flow_version: "1.0"`.

Steps:

1. Edit **one line** in `flowVersions.ts` (for example `onboarding: "2.1"`). **Only bump the affected flow.**
2. **Do not** change trackers — `createFlowAnalytics` and pageviews pick up the new version via `getFlowStamp()`.
3. Update the catalog version table and ADR notes if needed.
4. Add a contract test asserting the new `flow_version`, document the PostHog filter change for analysts (`flow = onboarding AND flow_version = 2.1`), and run verification.

---

## Procedure: Add a new flow scope

1. Register scope key in `ANALYTICS_FLOWS_VERSIONS` (start with `null` unless shipping versioned on day one); `AnalyticsFlowScope` updates via `keyof typeof`.
2. Create `flows/<flow>/{events.ts,<flow>.analytics.ts,index.ts}` using `createFlowAnalytics({ flow: "<flow>" })`.
3. Update `getAnalyticsFlowForPath()` (and optionally `RoutePageNameMap`) in `pageViews.ts`.
4. Re-export from `flows/<flow>/index.ts` and `analytics/index.ts`.
5. Add contract tests for path→flow and sample event stamp (no ESLint change needed if call sites import `@/analytics`).
6. Document in catalog (new section) and guide (flow scopes table); update ADR only for architectural decisions.

---

## Procedure: Add or change pageviews & call events

- **Route pageview (new path):** add to `RoutePageNameMap` in `pageViews.ts` if a stable name is needed, ensure `getAnalyticsFlowForPath()` returns the flow (stamped via `getFlowStamp()` in `getPageViewFlowProps`), and document in catalog pageviews table.
- **Step pageview (same URL, different step):** used for login (`trackLoginStepPageView`) and schedule (`trackOnboardScheduleStepPageView`) via `Analytics.pageView` with `...getFlowStamp(...)` and `page_step`. Add only when product/analytics explicitly need sub-step funnel data.
- **Dashboard vs onboarding call events:** same event **name**, different **flow** (`onboardingAnalytics` in `callScheduling.analytics.ts` vs `dashboardAnalytics` in `callActions.analytics.ts`). Check parity needs on the other surface via catalog **Known coverage gaps**.

---

## Verification

Run after any analytics change, and check the full checklist and common mistakes table in [references/events.md](references/events.md):

```bash
cd lib/src/javascript/apps/user-portal && pnpm typecheck
cd lib/src/javascript && pnpm exec vitest run --config apps/user-portal/vitest.config.ts
```

## Related paths

- Code: `apps/user-portal/src/analytics/`
- Guide: `docs/analytics/user-portal-analytics-guide.md`
- Catalog: `docs/analytics/user-portal-analytics-catalog.md`
- ADR: `docs/adr/0010-user-portal-flow-scoped-analytics-versioning.md`
