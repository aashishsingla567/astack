---
name: debug
description: Debug a frontend bug by reading the app's runtime logs yourself. log() from @financialist/utils-core posts to a local log server that writes .debug/logs.jsonl. Load when diagnosing web or Expo app behaviour that needs runtime values, instead of asking the user to paste console output.
---

# Debug with file-backed logs

Reproduce, find the root cause, fix it, add a regression test where one fits. To see runtime values without asking the user to paste console output, use the file-backed `log()` below, then remove every call before handing back.

## Pieces

- Client: `log(...args)` in `lib/src/javascript/libs/utils/core/src/file-logs/log.ts`, exported from `@financialist/utils-core`. It always calls `console.log`, then fire-and-forget POSTs `{ ts, args }` to `process.env.LOG_SERVER_URL ?? "http://localhost:19876/log"`. If the server is down, only the console output happens; nothing throws. `Error` arguments are serialized to `{ name, message, stack }`.
- Server: [scripts/log-server.ts](scripts/log-server.ts) (`skills/optional/debug/scripts/log-server.ts` in `astack`, or `.agents/skills/debug/scripts/log-server.ts` when installed in a repo). Accepts `POST /log` (not `/`) with a JSON body, appends it as one line to `.debug/logs.jsonl` relative to the directory you start it from, and sends CORS headers so browser pages can post.
- Tail tool: [scripts/tailLogs.ts](scripts/tailLogs.ts) (`skills/optional/debug/scripts/tailLogs.ts` in `astack`, or `.agents/skills/debug/scripts/tailLogs.ts` when installed in a repo). Follows `.debug/logs.jsonl` in the current directory forever, with an optional `--search <text>` filter.

`.debug` is gitignored. Run every command below from the repo root so the server and the readers use the same `.debug/` folder. The scripts are plain TypeScript with only `node:` imports; Node 24 (the repo's engine) runs them directly.

Keep the default port. In browser and Expo bundles `LOG_SERVER_URL` is not exposed (no `NEXT_PUBLIC_` or `EXPO_PUBLIC_` prefix), so the client always posts to port 19876. Setting `LOG_SERVER_PORT` on the server only helps Node-side callers that also set `LOG_SERVER_URL`.

## Workflow

### 1. Start the server (from the repo root)

Start it in the background and record its PID. Do not chain a wait or tail into the same shell call.

```bash
mkdir -p .debug; nohup node .agents/skills/debug/scripts/log-server.ts > .debug/log-server.out 2>&1 & echo $! > .debug/log-server.pid
```

In a separate call, check it:

```bash
curl -s -m 5 -X POST localhost:19876/log -H 'Content-Type: application/json' -d '{"ts":"probe","args":["probe"]}'   # prints: ok
cat .debug/log-server.out
```

If `.debug/log-server.out` shows `EADDRINUSE`, another server holds 19876, often another agent's in a sibling worktree, writing to that worktree's `.debug/`. Find it with `lsof -nP -iTCP:19876 -sTCP:LISTEN`. If the PID is not the one in your `.debug/log-server.pid`, do not kill it; tell the user and ask.

### 2. Add log calls

Put the marker at the end of each line you add, including the import, so cleanup is one pass:

```ts
import { log } from "@financialist/utils-core"; // [file-logs]

log("cart state:", cart); // [file-logs]
log("api response:", { status, data }); // [file-logs]
```

Do not put the marker first (`// [file-logs] log(...)`): that comments the call out. The usage note at the top of `log.ts` shows it that way and is wrong. If the file already imports from `@financialist/utils-core`, still add the separate marked import line rather than editing the existing one.

### 3. Run the app and read the log

Device notes:

- Web (advisor-portal, user-portal): works from the browser; the pages are https but `http://localhost` is allowed.
- iOS simulator: `localhost` is the Mac, no setup.
- Android emulator or USB device: `adb reverse tcp:19876 tcp:19876` first.
- Physical iOS device: cannot reach the Mac's `localhost`; use the simulator.

Read the file one shot at a time:

```bash
tail -n 50 .debug/logs.jsonl
grep -i "cart state" .debug/logs.jsonl | tail -n 20
```

`node .agents/skills/debug/scripts/tailLogs.ts --search <text>` follows the file and never exits; run it only as a background task or suggest it to the user.

### 4. Clean up (required before handing back)

Remove every marked line. Exclude `log.ts`, whose comments contain the marker text:

```bash
git grep -l --untracked -F '// [file-logs]' -- lib/src/javascript ':!lib/src/javascript/libs/utils/core/src/file-logs' \
  | xargs sed -i '' '/\/\/ \[file-logs\]/d'
git grep -n --untracked -F '// [file-logs]' -- lib/src/javascript ':!lib/src/javascript/libs/utils/core/src/file-logs'   # expect no output
```

`sed -i ''` is the macOS form; on Linux use `sed -i`. Then stop your server by its PID and remove the logs:

```bash
kill "$(cat .debug/log-server.pid)" && rm -rf .debug
```

Run the affected project's lint and typecheck afterwards; a missed marker or a leftover import shows up there.
