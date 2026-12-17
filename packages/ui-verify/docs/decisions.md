# Decisions after independent review

| Opus finding | Current implementation |
| --- | --- |
| Contract-to-code gap | Executable Playwright specs with test-file hashes and git identity recorded in `result.json`; `check` overlays the project Playwright config with a typed reporter writing `verdicts.jsonl`. |
| No shared-tenant reset | Fixture-only runs; provisioning and reset are prerequisites for a future integration adapter. |
| Recording ambiguity | One PR video without idle bloat. Capture useful native contexts only; one-pass assembly; compact cleanup of rendered media by default; debug retention opt-in. No desktop or session claim. |
| Overbuilt controller/viewer | Project's own Playwright runner and `verdicts.jsonl` reporter; thin Node orchestration for server ownership, bundle capture, video rendering, and PR publication. |
| Task runner/version mismatch | Project supplies its runner and `@playwright/test`; `check` resolves it from the target project and generates a temporary overlay config. |
| Port/worktree collisions | Ephemeral port allocation, owned server process group, lock files, and optional run-header identity (`identityHeader`). |
| Upload ambiguity | Full PR URL, clean-tree and PR-head verification, staging and readback, exact comment ID, one latest video. |
| Model benefit unproven | Defer model execution; evaluate labelled action states and controlled end-to-end benefit before promotion. |
| T3 dependency | Agents invoke CLI verbs and read text or `--json` outputs; no shared browser or auth attachment assumed. |

Hashing is not a sandbox; server ownership without a header is not an app SHA endpoint; remote archive and cross-machine serialization are absent; decodeability and size do not prove video readability. Current `README.md` and source files supersede older historical notes.
