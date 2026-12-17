---
name: ts-discipline
description: >-
  Strict TypeScript discipline: discriminated unions, branded types,
  constructive modeling, unknown over any, runtime schema parsing at boundaries,
  no unsafe casts (`as any`/`as never`/`!`), exhaustiveness checks, and honest
  tests. Use proactively when writing or reviewing .ts/.tsx files.
---

# TypeScript Discipline

Make illegal states unrepresentable and keep fixes honest. A failing typecheck means the code or types are wrong, never the compiler.

## Core Rules

| Rule | Standard |
|------|----------|
| Discriminated unions | Model variants with a literal `kind` (or `type`) discriminant so impossible states cannot be constructed. Avoid bags of optional fields. |
| Branded types | Brand domain primitives with `& { readonly __brand: "X" }` so IDs and units cannot be mixed up. Produce brands only through a verifying type guard (`v is AgentId`) or schema parser, never `as`. |
| Constructive modeling | Choose shapes that prevent illegal values by construction: `[T, ...T[]]` for non-empty arrays, `start` + `duration` for ranges. |
| Simplest total type | Keep `T[]` while all operations stay total. Tighten to `NonEmpty<T>` only where the looser type would force `!`, a cast, or a "should never happen" throw. |
| `unknown` over `any` | External, serialized, or untrusted data starts as `unknown`. |
| Schemas before hand-written guards | Use the repo's runtime schema library (e.g. Zod) at system boundaries and infer domain types via `z.infer`. |
| No dishonest casts | Ban `as any`, `as never`, split casts (`as unknown as T`), cast-hiding helpers (`function asX(v: unknown) { return v as X }`), non-null `!` to silence errors, and `@ts-ignore`/`@ts-expect-error`/eslint suppressions. |
| Narrowing hierarchy | Discriminant `switch` > `in` operator > `typeof` / `instanceof` > verifying type guard > validated conversion. |
| Honest type guards | A type guard (`isX`, `hasX`) must actually verify every property it claims. |
| Exhaustiveness checks | Put `const _exhaustive: never = x;` in default switch branches so adding a union member fails compilation everywhere it is unhandled. |
| `satisfies` over `as` | Validate a literal's shape with `satisfies` without widening literal types or silencing mismatches. |
| Boundary validation | Parse once where untrusted data enters (HTTP, IPC, CLI, storage, config) into named domain types. `Record<string, unknown>` stops at the boundary; trust internal types inside. |
| Schema-derived types | Prefer `Pick`, `Omit`, `Parameters`, `ReturnType`, `Awaited`, and `typeof` over duplicating interfaces. |
| Object arguments | Pass an options object rather than long positional parameter lists so call sites are self-documenting (skip on hot inner loops). |
| Real tests | Do not mock the unit under test. Use typed fixture builders and real test primitives; verify UI behavior in a real build. |
| Structured telemetry | Use structured logger diagnostics with IDs and context. Leave no stray `console.log` in shipped code. |

See `references/patterns.md` for concrete before/after examples.
