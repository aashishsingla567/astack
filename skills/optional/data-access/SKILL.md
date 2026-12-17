---
name: data-access
description: Where API endpoints, types, HTTP clients and TanStack Query hooks live in the frontend (advisor-portal vs user-portal/mobile), query-key and invalidation conventions, and the global error/auth handling. Load before adding or changing an API call, query or mutation.
---

# Data access

Paths are relative to `lib/src/javascript/`.

The workspace has two API surfaces with different wiring. "AP" is the advisor API, used by `apps/advisor-portal`. "TF" is the end-user API, used by `apps/user-portal` and `apps/mobile/tf-mobile`. Decide which one you are touching first; the layouts differ.

## `@financialist/data-access` (libs/data-access)

There is no generic `api/`, `types/` or `mappers/` folder. Everything is per domain under `src/services/<domain>/`:

- `ap/` request/response types (and constants) for the advisor API. No HTTP code.
- `tf/` for the end-user API: `types.ts`, `api.ts` (a `createTf<Domain>Api(http)` factory), and optionally `queries.ts` / `mutations.ts` exporting `createQueryHooks({ http })` / `createMutationHooks({ http })`.
- `common/` types shared by both, plus pure mappers named `adapters.ts`, `keyMetrics.ts`, `keyMetricItems.ts`, `modal-mappers/`.

Endpoint paths are constants, never inline strings: `src/config/ap-api.config.ts` (`AP_API_CONFIG`) and `src/config/tf-api.config.ts` (`TF_API_CONFIG`).

Import through the entry points, which are hand-maintained barrels. A new domain or file is invisible until you add an `export *` line:

| Import                                   | Barrel                                       |
| ---------------------------------------- | -------------------------------------------- |
| `@financialist/data-access/ap`           | `src/ap.ts`                                  |
| `@financialist/data-access/tf`           | `src/tf.ts`                                  |
| `@financialist/data-access/common`       | `src/common.ts`                              |
| `@financialist/data-access/react-query`  | `src/react-query/index.ts` (namespaced)      |
| `@financialist/data-access/config`       | `src/config/index.ts` (API config, TF keys)  |
| `@financialist/data-access/interceptors` | `src/interceptors/index.ts`                  |
| `@financialist/data-access/next`         | `src/next/index.ts` (`createCookieInjector`) |

`react-query/index.ts` exports each service as a namespace (`familyTfQueries`, `profileTfMutations`, ...) because every service exports the same `createQueryHooks` / `createMutationHooks` names. Add new TF hook modules there the same way.

`src/contract/ap/routes.json` and `schemas.json` are a JSON Schema snapshot of the backend AP contract. The advisor-portal mock API (`apps/advisor-portal/src/testing/mock-api/contract.ts`) validates fixtures against it; do not hand-edit it to make a test pass.

## Advisor portal (AP)

The HTTP code lives in the app, not the lib.

- Client: `apps/advisor-portal/src/services/config.ts` exports `httpInstance` (a direct `axios.create` with a custom `paramsSerializer` that drops null/undefined, repeats array keys and encodes spaces as `%20`). Do not swap it for `createAxiosHttpClient`.
- Service functions: `apps/advisor-portal/src/services/<domain>.ts`, re-exported from `src/services/index.ts` and imported as `@/services`. They take types from `@financialist/data-access/ap` and paths from `AP_API_CONFIG`.
- Queries: `apps/advisor-portal/src/hooks/queries/<domain>.queries.ts`. Mutations: `apps/advisor-portal/src/hooks/mutations/<domain>.mutation.ts` (some files use `.mutations.ts`; match the domain's existing file). Both start with `"use client"`.
- Query keys: `apps/advisor-portal/src/hooks/queries/queryKeys.ts` (`QUERY_KEYS`), re-exported from `hooks/queries/index.ts`.

Golden example (service, query, mutation for one domain):
`apps/advisor-portal/src/services/compliance.ts`, `apps/advisor-portal/src/hooks/queries/compliance.queries.ts`, `apps/advisor-portal/src/hooks/mutations/compliance.mutations.ts`.

## User portal and mobile (TF)

The API calls and hooks live in the lib; apps only bind them to their own HTTP client.

- Client: `apps/user-portal/src/services/config.ts` and `apps/mobile/tf-mobile/src/services/config.ts` build `httpInstance` with `createAxiosHttpClient` from `@financialist/data-access`.
- Hooks: write them in `libs/data-access/src/services/<domain>/tf/queries.ts` or `mutations.ts`, then bind in the app:
  - user-portal: `apps/user-portal/src/hooks/queries/<domain>.queries.ts` destructures `<domain>TfQueries.createQueryHooks({ http: httpInstance })` from `@financialist/data-access/react-query`.
  - mobile: `apps/mobile/tf-mobile/src/queries/<domain>.ts` and `src/mutations/<domain>.ts` import `createQueryHooks` straight from `@financialist/data-access/services/<domain>/tf/queries`.
- Query keys: `libs/data-access/src/config/tf-query-keys.ts` (`QUERY_KEYS`, imported from `@financialist/data-access/config`). Shared by user-portal and mobile.
- `prefetchQuery` cannot use the bound hooks; call the raw `createTf<Domain>Api(httpInstance)` function with the same key (see `apps/user-portal/src/components/Common/PrefetchData.tsx`).

Golden example: `libs/data-access/src/services/family/tf/{api,queries,mutations}.ts` and `apps/user-portal/src/hooks/queries/family.queries.ts`.

## Query keys

- Key values are the endpoint path strings themselves (`QUERY_KEYS.TASKS.GET === AP_API_CONFIG.TASKS.GET`). Add the endpoint to the API config first, then reference it from `QUERY_KEYS`.
- Shape is `[QUERY_KEYS.X.Y]` with no params, or `[QUERY_KEYS.X.Y, params]` where `params` is the same request-params object passed to the service. Do not spread params into separate key elements.
- Invalidate with a subset object, relying on TanStack's partial matching: `invalidateQueries({ queryKey: [QUERY_KEYS.TASKS.GET, { family_id }] })` hits every `[QUERY_KEYS.TASKS.GET, { family_id, ...rest }]`. Use the backend's snake_case field names, or the match silently fails.
- When advisor-portal client lists must refresh, use `apps/advisor-portal/src/hooks/queries/invalidateClientListQueries.ts` rather than listing the keys again.

## Defaults you must account for

Both web apps create their `QueryClient` in `src/providers/ReactQuery.tsx` with `defaultQueryOptions` from `@financialist/utils-core`: `staleTime` 24h, `retry: false`, `retryOnMount: false`, no refetch on focus or reconnect. Data does not refresh on its own; every mutation that changes server state must invalidate (or `setQueryData`) the affected keys. Override `staleTime` per query only when the data really is live.

## Errors and auth

- Backend error bodies are `{ error: string }`, typed as `ApiError` from `@financialist/data-access/tf` (advisor-portal re-exports it from `hooks/mutations/mutationTypes.ts`). There is no `message` field. Read it with `error.response?.data.error ?? "fallback"` or `getApiErrorMessage(error, fallback)` from `@financialist/data-access/common`.
- `createNetworkErrorNormalizer` (registered last on the advisor-portal and user-portal clients; mobile does not use it) gives network failures and timeouts a synthetic `response` with `status: 0` and the same `{ error }` shape, so the expression above also covers offline. Keep it the last response interceptor.
- The global handler (`handleGlobalReactQueryError`, wired in each `ReactQuery.tsx`) already handles 401 (toast and `/logout`), 444 (maintenance), 426 (reload), 5xx and network errors. Do not re-handle these in a hook.
- Query errors never get the generic toast; the component renders its own error state. A mutation gets the generic toast only when it has no `onError`. Passing any `onError` (even one that forwards to an optional callback) suppresses it, so that handler must show its own toast.
- Set `meta: { skipUnauthorizedRedirect: true }` on a mutation whose 401 is an expected answer (login, logout), as in `useLogoutAuth` in `apps/advisor-portal/src/hooks/mutations/index.ts`.
- Web auth is the session cookie: the web clients use `withCredentials: true`. On the server (RSC, layouts) the same `httpInstance` forwards the request cookies through `createCookieInjector`, and a 401/444 calls Next `redirect`. Do not add an `Authorization` header or read tokens yourself.
- Mobile sends the token as a manual `Cookie: tf-token=...` header with `withCredentials: false` and the `xhr` adapter (`apps/mobile/tf-mobile/src/services/config.ts`); the comments there explain why. Keep both.

## Hook signatures

Most existing hooks take positional arguments (`params, enabled = true` for queries; `onSuccessCallback, onErrorCallback, ...ids` for mutations). Newer hooks take one options object, for example `useSubmitComplianceRpq({ onSuccess, onError })` and `useSendChatbotQuery` in `apps/advisor-portal/src/hooks/mutations/chatbot.mutations.ts`. Use an options object for any new hook with more than one argument; leave existing signatures alone unless the task is that refactor.
