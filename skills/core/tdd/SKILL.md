---
name: tdd
description: >-
  Test-driven development and good/bad test standards. Use when building
  features or fixing bugs test-first, writing or reviewing tests, checking for
  tautological or implementation-coupled assertions, or deciding when to mock.
---

# Test-driven development

TDD is the red-green loop. Use this skill when building or fixing code test-first and when reviewing existing tests. Apply every section before and during each cycle.

When exploring a codebase, read `GLOSSARY.md` if it exists so test names and interface vocabulary match the project's domain language. Respect ADRs in the area you touch.

## What a good test is

Tests verify behavior through public interfaces, not implementation details. Code can change completely while tests stay green. A good test reads like a specification. A name such as "user can checkout with valid cart" states what capability exists and survives refactors because it ignores internal structure.

See [tests.md](tests.md) for good and bad test examples and [mocking.md](mocking.md) for mocking guidelines.

## Where tests go

A seam is the public boundary where you observe behavior without reaching inside. Place tests at seams, never against internals.

**Test only at agreed seams.** Before writing tests for a feature or bug fix, list the seams under test and confirm them with the user. Give each proposed seam a one-line note on what it catches and what it misses. Agreeing on seams up front focuses testing on critical paths and complex logic instead of trivial edge cases.

## Anti-patterns

- **Implementation-coupled.** The test mocks internal collaborators, tests private methods, or checks state through a side channel, such as querying the database directly instead of calling the public interface. It breaks during refactors even when behavior has not changed.
- **Tautological.** The assertion recomputes the expected value with the same logic as the code under test (`expect(add(a, b)).toBe(a + b)`), reuses a production helper to build the expected output, or asserts a constant equals itself. The test passes by construction even when the behavior is broken. Derive expected values from an independent source of truth: a known literal, a worked example, or the specification.
- **Mock drift.** A boundary mock returns, throws, or writes something the real dependency never would, so the test passes against behavior that does not exist. Ground mocks in an independent source of truth: a recorded response, the dependency's docs or types, or a contract test.
- **Horizontal slicing.** Writing all tests first and all implementation later tests imagined shapes instead of user-facing behavior. Work in vertical slices instead. Write one test, make it pass with minimal code, and repeat. Each test is a tracer bullet informed by the previous cycle.

## Rules of the loop

- **Red before green.** Write the failing test first, then write only enough code to pass it. Do not add speculative code for future tests.
- **One slice at a time.** Run one seam, one test, and one minimal implementation per cycle.
- **Keep refactoring separate.** Finish the red-green cycle first, then refactor while behavior tests stay green.

## Example when testing a total calculation

You need to verify that `calculateTotal` adds item prices.

- **Bad** Compute `const expected = items.reduce((sum, i) => sum + i.price, 0)` in the test and assert `expect(calculateTotal(items)).toBe(expected)`. If the formula shares the same bug as the implementation or reuses a production helper, the test still passes when the behavior is wrong.
- **Good** Pass concrete inputs and assert an independent literal: `expect(calculateTotal([{ price: 10 }, { price: 5 }])).toBe(15)`.

## Upstream provenance

Adapted from Matt Pocock's `tdd` skill in `mattpocock/skills` at commit `4cf254eb8ad1036500595515332f8b3030c25cce`, licensed under the MIT License. See [LICENSE](LICENSE).
