---
name: tech-writing
description: >-
  Layered technical-writing standard that combines Diátaxis structure, Google
  developer style, STE rules, Global English syntax, and prose-unslop. Use
  proactively when writing or reviewing READMEs, docs, RFCs, ADRs, runbooks,
  architecture notes, PR descriptions, or commit messages.
---

# Technical writing

Write so a tired engineer understands the text on the first read. Always pair this skill with `prose-unslop`.

- Cut every word that does no work.
- Use the short, everyday word: "use", not "utilize".
- When a rule makes a sentence worse, fix the sentence another way or leave it alone.
- Write the real symbol, file, flag, or command name, not a synonym or a description of it.
- Do not invent jargon. Use the words a developer says out loud. Define a named pattern the first time it appears.

## Vary the rhythm

- Mix sentence lengths. Split a sentence that carries two thoughts. Keep a longer sentence that carries one.
- Take a clear point of view in explanations. Keep reference docs dry.

## Example from a troubleshooting guide

- **Bad** "If startup fails, check your environment and try again."
- **Good** "If startup reports `EADDRINUSE` on port 3000, run `lsof -i :3000` to identify the process using that port."

## Pick one mode first (Diátaxis)

Give each document one mode. Do not mix modes. Split the document and link the parts instead.

- **Tutorial (learning by doing).** State what the learner builds. Every step produces a visible result and says what the learner should see. Keep explanation to one clause plus a link.
- **How-to (steps to a goal).** Solve the reader's problem. Assume competence. Give actions only. Name the guide after the task.
- **Reference (facts for lookup).** Describe only. Be dry, complete, and exact. Mirror the structure of the thing described.
- **Explanation (understanding and why).** Cover one bounded topic. Give context: design decisions, history, constraints, and alternatives. Opinion belongs here and nowhere else.

## Write sentences to the reader (Google developer style)

- Address the reader as "you", in the present tense.
- Name who does what. Use passive voice only when the actor is unknown or beside the point.
- Write instructions as direct commands. Put the condition before the instruction and the common case first.
- Do not use buzzwords or figurative language. In procedures, do not write "please", "simply", "easy", or "quickly".
- Do not announce what you are about to explain. Do not start consecutive sentences with the same phrase.
- Write link text that says where the link goes.
- Use sentence-case headings and one `h1` per page. Do not skip heading levels.
- Use numbered lists for ordered steps and bullets for everything else. Introduce each list with a complete sentence and keep its items parallel.
- Put code, flags, and paths in code font. Put UI labels in bold. Use serial commas. Drop "etc.".

## Load one statement at a time (STE rules)

- Write one instruction per sentence, and one thought per sentence everywhere else.
- Split instructions longer than about 20 words and other sentences longer than about 25.
- Put any warning or condition before the step it guards.
- Keep "the" and "a". Do not write telegraphic fragments.
- Give each word one meaning, and pick one verb per action.
- Avoid "-ing" constructions where a direct verb works.

## Leave no sentence open to two readings (Global English)

- Place "only" and "not" directly next to the word they modify.
- Break up long noun strings.
- Make every "it", "they", and "this" point to one obvious noun, never to a whole preceding clause.
- Keep verbs and structural words such as "that".
- Use periods, not semicolons or em dashes. Avoid slashes and "(s)". Make parenthetical text a complete unit.
- Call each concept by one consistent name everywhere.
- Skip idioms, colloquialisms, Latin abbreviations, and metaphors.

## PR descriptions, commits, UI copy, and paths

- Run `prose-unslop` on every document, PR body, and commit message this skill touches.
- Write a PR description as a briefing a reviewer can read in under a minute. State what changed, why, and how you verified it. Link raw logs, SHA lists, and noisy tables instead of pasting them inline.
- Product UI copy is not documentation. For UI strings, use `prose-unslop` and the product's copy conventions.
- Write real paths. Verify every count, file path, and command against the actual tree at the commit that lands it.
