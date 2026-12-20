---
name: commit-message
description: Write Conventional Commit messages from staged git changes with concise subjects and optional why bodies. Use when drafting commit messages or reviewing staged diffs.
---

# Commit message

Write Conventional Commit messages from the staged changes.

## Process

1. Run `git status --short` and `git diff --cached` before writing a message.
2. Stop and ask if nothing is staged or if the staged diff mixes unrelated changes that belong in separate commits.
3. Choose one type from the list below. If a single subsystem changed, you may add a lowercase scope in parentheses.
4. Write the subject line in imperative mood, in 50 characters or fewer, with no trailing period.
5. Add a short body only when the diff does not explain why the change happened, or when a breaking change needs a `BREAKING CHANGE:` footer. Put a blank line before the body and wrap it at 72 characters.

## Types

- `feat` for a user-visible capability or command.
- `fix` for a bug fix or regression repair.
- `refactor` for an internal code change that keeps behavior intact.
- `docs` for documentation and README updates.
- `test` for new or updated tests.
- `build` for dependency, packaging, or bundler changes.
- `ci` for workflow and verification pipeline updates.
- `chore` for repository maintenance that does not change shipped code.

## Rules

- Describe only files and behavior present in `git diff --cached`.
- Use the imperative verb form ("add", "fix", "remove") rather than past tense ("added", "fixed").
- Keep one commit focused on one logical change.

## Example when only the test is staged

The staged diff adds a regression test. The fix is still unstaged.

- **Bad** `fix(search): keep focus after clearing the query`
- **Good** `test(search): check focus after clearing the query`

See [more commit message examples](references/examples.md).
