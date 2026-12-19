# Decisions after independent review

| Review finding               | Version 0.1 response                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract-to-code gap         | Executable specs plus manifest, profile, helper, and config hashes; frozen copies retained during execution or debug; case IDs, assertions, videos, and traces reconciled.   |
| No shared-tenant reset       | Isolated fixture runs are the default. `baseURL` runs use the app as it is, with no reset, and every record says it is not isolated.                                          |
| Native capture and traces    | Scoped contexts record `recordVideo` (`showActions`) for one-pass H.264 `review.mp4` assembly and `context.tracing` (`traces/<CASE-ID>.zip`) for agents; no custom recorder. |
| Overbuilt controller and viewer | Project's Playwright (`@playwright/test` 1.63+), `npx playwright trace` and `show-trace`, and HTML report; thin orchestration for provenance, ownership, media, and publication. |
| Task runner and version mismatch | Project supplies its runner and `@playwright/test` (1.63+); validate config argument forwarding (`doctor --profile`, `{OVERLAY}`). |
| Port and worktree collisions | Allocated port, dedicated server, worktree run lock, process-group watchdog, and required `server.identityHeader` response verification. |
| Upload ambiguity             | Full PR URL, revision check, labelled candidate and incomplete exceptions, staging and readback, exact comment ID, one latest `review.mp4`; traces stay local or in CI artifacts. |
| Model benefit unproven       | No model calls during verification; defer model execution until controlled end-to-end benefit is shown.                                                                     |
| Direct CLI integration       | Agents invoke the CLI, read `result.json` and `traces/<CASE-ID>.zip` with `npx playwright trace`, and hand `review.mp4` or `show-trace` to humans; no shared browser assumed. |

Hashing is not a sandbox. Server ownership with `server.identityHeader` verifies the owned process on the allocated port, not an app commit endpoint. Remote trace archives and cross-machine serialization are absent. Video decodeability and file size do not prove visual readability. Nothing is masked in native video or traces, so runs must use disposable fixture data only. Current README and implementation describe the supported scope.
