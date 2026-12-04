---
output_type: context-health-report
audience: any
shipped: true
high: 8
low: 5
---

# Context health report rubric

Shipped default. A workspace saves this with `/artemis:rubric` and edits it from there. The saved copy in Quiver wins over this file.

Score each dimension 0 to 5 from the report alone. Add up the total. For routing, the score out of 10 is `total / max * 10`, compared against `high` and `low` above. Then write the shape paragraph.

## Dimensions

### 1. Evidence per finding
**What's scored:** whether each finding quotes the statements involved and says exactly where they are.

**Score guide:**
- 0 = Findings are described ("positioning seems inconsistent") with nothing quoted.
- 2 = Some findings quote both statements; others only name the field.
- 4 = Every finding quotes and locates its statements; one lacks a link or a date.
- 5 = Every finding quotes exactly, names the field or artifact, and links or dates it.

**Maps to:** Cross-cutting.

### 2. Coverage
**What's scored:** whether all four checks ran across every store requested, and the report says so.

**Score guide:**
- 0 = One check or one store only, with no coverage line.
- 2 = Two or three checks, or a store skipped without saying why.
- 4 = All four checks across all stores; the coverage line omits counts.
- 5 = All four checks across all stores, with counts read and every skip explained.

**Maps to:** Cross-cutting.

### 3. Severity ranking
**What's scored:** whether findings are ordered by what would make a skill draft something wrong.

**Score guide:**
- 0 = Unordered, or no severity given.
- 2 = Severity given but housekeeping ranks above a voice or proof contradiction.
- 4 = Ordered correctly; one finding's severity ignores a live artifact depending on it.
- 5 = Ordered correctly, with severity raised where a live artifact depends on the finding.

**Maps to:** First Impression.

### 4. Fix routing
**What's scored:** whether each finding gets the right route: proposal for context, decision for memory, archives and filing, task for revising artifacts.

**Score guide:**
- 0 = A fix applied directly, or context changed outside a proposal.
- 2 = Routes present but one is wrong (a memory forgotten by task, an archive with no decision).
- 4 = Every route right; one context proposal uses `correct` where `add` fits.
- 5 = Every route right, every proposal the smallest correct op, every decision answerable without opening anything.

**Maps to:** Cross-cutting.

### 5. Restraint
**What's scored:** whether the report flags only real contradictions, stale facts, duplicates and unfiled evidence.

**Score guide:**
- 0 = Three or more findings are style opinions or emphasis differences.
- 2 = One or two findings are opinions, or age alone is flagged on positioning or voice.
- 4 = Every finding is real; one duplicate pair is arguably distinct.
- 5 = Every finding is one of the four kinds and would change what a skill drafts or reads.

**Maps to:** Cross-cutting.

### 6. Customer language integrity
**What's scored:** whether unfiled research and customer-language findings use verbatim customer words only.

**Score guide:**
- 0 = The team's own copy is proposed as customer language.
- 2 = Quotes verbatim but without who and where.
- 4 = Verbatim with source; one missing a date.
- 5 = Every quote verbatim with who, where and date.

**Maps to:** Discovery.

## Total

6 dimensions, 30 points.

## Sure yes

Any one of these present means the output is good enough to move on whatever the total:

- Every finding in sections 2 to 5 appears once in Fixes routed with a link to its Quiver object.
- A severity 3 finding quotes both statements and its fix is already a pending proposal.

## Sure no

Any one of these present means the output is an automatic low:

- Uses a word from `wordsToAvoid`.
- States a figure, customer or quote not in context, research or a cited source.
- Reports a fix as done that was archived, forgotten or filed without a decision answered yes.
- Proposes the team's own words as `customerLanguage`.

## Shape

Write two to four sentences naming where the strengths and the gaps cluster (for example, "thorough on context, thin on memory"), and which one dimension to fix first. Fix routing comes first whenever it scores 2 or lower, because a wrong route changes the workspace without a person's yes.
