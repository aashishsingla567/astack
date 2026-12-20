---
name: ts-discipline
description: >-
  Strict TypeScript discipline: discriminated unions, branded types,
  constructive modeling, unknown over any, runtime schema parsing at boundaries,
  no unsafe casts (`as any`/`as never`/`!`), exhaustiveness checks, and honest
  tests. Use proactively when writing or reviewing .ts/.tsx files.
---

# TypeScript discipline

Make illegal states unrepresentable and keep fixes honest. A failing typecheck means the code or the types are wrong, never the compiler.

## Core rules

| Rule | Standard |
|------|----------|
| Discriminated unions | Model variants with a literal `kind` (or `type`) discriminant so impossible states cannot be constructed. Avoid bags of optional fields. |
| Branded types | Brand domain primitives with `& { readonly __brand: "X" }` so IDs and units cannot be mixed up. Produce brands only through a verifying type guard (`v is AgentId`) or a schema parser, never through `as`. |
| Constructive modeling | Choose shapes that prevent illegal values by construction: `[T, ...T[]]` for non-empty arrays, `start` plus `duration` for ranges. |
| Simplest total type | Keep `T[]` while every operation on it stays total. Tighten to `NonEmpty<T>` only where the looser type would force `!`, a cast, or a "should never happen" throw. |
| `unknown` over `any` | External, serialized, or untrusted data starts as `unknown`. |
| Schemas before hand-written guards | Use the repo's runtime schema library (for example Zod) at system boundaries and infer domain types from it (`z.infer` in Zod). |
| No dishonest casts | Ban `as any`, `as never`, split casts (`as unknown as T`), cast-hiding helpers (`function asX(v: unknown) { return v as X }`), non-null `!` to silence errors, and `@ts-ignore`, `@ts-expect-error`, or eslint suppressions. |
| Narrowing hierarchy | Prefer, in order: a discriminant `switch`, the `in` operator, `typeof` or `instanceof`, a verifying type guard, a validated conversion. |
| Honest type guards | A type guard (`isX`, `hasX`) must verify every property it claims. |
| Exhaustiveness checks | Put `const _exhaustive: never = x;` in the default branch of a switch. Adding a union member then fails compilation everywhere it is unhandled. |
| `satisfies` over `as` | Check a literal's shape with `satisfies`. It keeps literal types and reports mismatches. |
| Boundary validation | Parse untrusted data once where it enters (HTTP, IPC, CLI, storage, config) into named domain types. `Record<string, unknown>` stops at the boundary. Trust internal types inside it. |
| Schema-derived types | Prefer `Pick`, `Omit`, `Parameters`, `ReturnType`, `Awaited`, and `typeof` over duplicate interfaces. |
| Object arguments | Pass an options object instead of a long positional parameter list so call sites document themselves. Skip this in hot inner loops. |
| Real tests | Do not mock the unit under test. Use typed fixture builders and real test primitives. Verify UI behavior in a real build. |
| Structured telemetry | Log diagnostics through a structured logger with IDs and context. Leave no stray `console.log` in shipped code. |

## Example when reading an API response

The endpoint sometimes returns an error object instead of a user.

- **Bad** `const user = (await response.json()) as User` lets an error object reach the UI as a user.
- **Good** Check `response.ok` and handle the error response first. On success, use `const user = UserSchema.parse(await response.json())` to validate the payload.

See [more TypeScript patterns](references/patterns.md).
