# User Portal Analytics Reference

Code templates, flow-mapping tables, documentation rules, verification checklist, and common mistakes for [SKILL.md](../SKILL.md).

## Flow registry definition

```ts
export const ANALYTICS_FLOWS_VERSIONS = {
  auth: null,
  onboarding: "2.0",
  profile: null,
  invites: null,
  asset_connectors: null,
  dashboard: null,
  data_views: null,
} as const;
```

## Flow selection table

| User action                                             | Flow               |
| ------------------------------------------------------- | ------------------ |
| Login, OTP, logout, post-login routing                  | `auth`             |
| Onboard basic / confirm / schedule / status wizard      | `onboarding`       |
| Profile settings change email/phone                     | `profile`          |
| Family invites (onboard or dashboard modal)             | `invites`          |
| AA, PAN, connectors, assets step                        | `asset_connectors` |
| Dashboard, UserStatus, InactiveWelcomeBack call actions | `dashboard`        |

## Event registration, tracker, call site, and test templates

Register the event in `flows/<flow>/events.ts`:

```ts
export const INVITES_EVENTS = {
  // ...
  MyNewEvent: "my_new_event", // snake_case string value
} as const;
```

Implement the tracker in `flows/<flow>/*.analytics.ts`:

```ts
export const trackMyNewEvent = (props: { foo: string }) => {
  invitesAnalytics.event(INVITES_EVENTS.MyNewEvent, props);
};
```

Wire the call site in a component or hook (success and failure paths when applicable):

```ts
import { trackMyNewEvent } from "@/analytics";

// on success:
trackMyNewEvent({ foo: "bar" });
```

Add a contract test in `analytics.contract.spec.ts`:

```ts
it("stamps flow on invites events", () => {
  trackMyNewEvent({ foo: "bar" });
  expect(captureEvent).toHaveBeenCalledWith(
    "my_new_event",
    expect.objectContaining({ flow: "invites" }),
  );
  expect(captureEvent.mock.calls[0][1].flow_version).toBeUndefined();
});
```

For `onboarding`, assert `flow_version: "2.0"`.

## Version bump snippets

Edit one line in `flowVersions.ts`:

```ts
onboarding: "2.1", // was "2.0"
```

Document the PostHog filter change for analysts:

```text
flow = onboarding AND flow_version = 2.1
```

## New flow scope template

Folder layout (`flows/billing/` example):

```text
flows/billing/
├── events.ts
├── billing.analytics.ts
└── index.ts
```

`events.ts` pattern:

```ts
import { createFlowAnalytics } from "../../createFlowAnalytics";

export const BILLING_EVENTS = { ... } as const;
export const billingAnalytics = createFlowAnalytics({
  flow: "billing",
});
```

In `flowVersions.ts`:

```ts
billing: null,
```

## Step pageview pattern

```ts
Analytics.pageView(pageName, {
  page_path: pathname,
  ...getFlowStamp("onboarding"),
  page_step: step,
});
```

## Documentation update map

| Change type                      | Update                                          |
| -------------------------------- | ----------------------------------------------- |
| New/changed event or button      | `user-portal-analytics-catalog.md`              |
| Architecture / pageview behavior | `user-portal-analytics-guide.md`                |
| New architectural decision       | ADR 0010 or new ADR                             |
| Closed coverage gap              | Remove row from catalog **Known coverage gaps** |

Do not duplicate full event tables in the guide — link to the catalog.

## Verification checklist

Before finishing any analytics task:

- [ ] Event registered in correct flow's `events.ts`
- [ ] Tracker uses `{flow}Analytics`, not raw `Analytics`
- [ ] Call site imports from `@/analytics`
- [ ] Catalog updated
- [ ] Version registry updated if versioning changed
- [ ] `getAnalyticsFlowForPath` updated if new routes/flow
- [ ] Contract test added/updated when stamps are non-obvious
- [ ] `pnpm typecheck` passes in user-portal
- [ ] `vitest run --config apps/user-portal/vitest.config.ts` passes

## Common mistakes

| Mistake                                        | Fix                                                                                                   |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `flow: onboarding` on login events             | Use `authAnalytics` / `flow: auth`                                                                    |
| Manual `flow_version: "2.0"` in component      | Use `track*` helper                                                                                   |
| New event without registry entry               | TypeScript may not catch if using string literal — always add to `{FLOW}_EVENTS`                      |
| Forgot `getAnalyticsFlowForPath` for new route | Pageviews miss `flow` stamp                                                                           |
| Bumped version in trackers instead of registry | Only change `ANALYTICS_FLOWS_VERSIONS`                                                                |
| `update_pan` as event name                     | API is `/profile/update_pan`; events are `pan_updated` / `pan_update_failed` under `asset_connectors` |
