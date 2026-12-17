---
name: tech-writing
description: >-
  Layered technical-writing standard combining Diátaxis structure, Google developer
  style, STE rules, Global English syntax, and prose-unslop. Use proactively when
  writing or reviewing READMEs, docs, RFCs, ADRs, runbooks, architecture notes,
  PR descriptions, or commit messages.
---

# Technical Writing

Write so a tired engineer understands on the first read. Always pair this skill with `prose-unslop`.

- Cut every word that does no work.
- Use the short, everyday word: "use", not "utilize".
- When a rule makes a sentence worse, fix the sentence another way or leave it alone.
- Write the real symbol, file, flag, or command name, not a synonym or a description of it.
- Do not invent jargon. Use the words a developer says out loud. Define a named pattern the first time it appears.

## Vary the Rhythm

- Mix sentence lengths. Split a sentence that carries two thoughts. Keep a longer sentence that carries one.
- Have a clear point of view in explanations. Keep reference docs dry.
- Be specific. Not "schema changes can cause issues", instead "a column rename fails the build".

## Pick One Mode First (Diátaxis)

One document, one mode. Do not mix modes; split and link instead.

- **Tutorial (learning by doing):** State what the learner builds. Every step produces a visible result and says what they should see. Keep explanation to one clause plus a link.
- **How-to (steps to a goal):** Solve the reader's problem. Assume competence. Action only. Name the guide by the task.
- **Reference (facts for lookup):** Describe only. Be dry, complete, and exact. Mirror the structure of the thing described.
- **Explanation (understanding and why):** One bounded topic. Give context: design decisions, history, constraints, alternatives. Opinion belongs here and nowhere else.

## Write Sentences to the Reader (Google Developer Style)

- Address the reader as "you", in the present tense.
- Name who does what. Use passive voice only when the actor is unknown or beside the point.
- Write instructions as direct commands. Put the condition before the instruction and the common case first.
- No buzzwords, figurative language, "please", or "simply" / "easy" / "quickly" in procedures.
- Do not pre-announce what you are about to explain, and do not start consecutive sentences with the same phrase.
- Write link text that says where the link goes.
- Sentence case headings. One `h1` per page, no skipped heading levels.
- Use numbered lists for ordered steps and bullets for everything else. Introduce lists with a complete sentence and keep items parallel.
- Put code, flags, and paths in code font. Put UI labels in bold. Use serial commas. Drop "etc.".

## Make Statements Load One at a Time (STE Rules)

- One instruction per sentence. One thought per sentence everywhere else.
- Split instructions longer than about 20 words and other sentences longer than about 25.
- Put any warning or condition before the step it guards.
- Keep "the" and "a" (no telegraphic/caveman fragments).
- Give each word one meaning and pick one verb per action.
- Avoid "-ing" constructions where a direct verb works.

## Leave No Sentence Open to Two Readings (Global English)

- Place "only" and "not" directly next to the word they modify.
- Break up long noun strings.
- Make every "it", "they", and "this" point to one obvious noun, never a whole preceding clause.
- Keep verbs and structural words such as "that".
- Use periods, not semicolons or em dashes. Avoid slashes and "(s)". Make parenthetical text a complete unit.
- Call each concept by one consistent name everywhere.
- Skip idioms, colloquialisms, Latin abbreviations, and metaphors.

## PR Descriptions, Commits, and Repo Specifics

- Always run `prose-unslop` on every document, PR body, and commit message this skill touches.
- A PR description is a briefing a reviewer can read in under a minute: state what changed, why, and how you verified it. Do not paste raw logs, SHA dumps, or noisy tables inline; link them.
- Product UI copy is not documentation. Use `prose-unslop` and the product's copy conventions for UI strings.
- Write real paths. Verify every count, file path, and command against the actual tree at the commit that lands it.
