---
output_type: os-health-report
audience: any
shipped: true
high: 8
low: 5
---

# OS health report rubric

Shipped default. A workspace saves this with `/artemis:rubric` and edits it from there. The saved copy in Quiver wins over this file.

Score each dimension 0 to 5 from the deliverable alone. Add up the total. For routing, the score out of 10 is `total / max * 10`, compared against `high` and `low` above. Then write the shape paragraph.

## Dimensions

### 1. Failures are read from records
**What's scored:** each failed or paused job cites the recorded step, error text and last success.

**Score guide:**
- 0 = failures stated without records
- 2 = job names only
- 4 = steps and errors, last success missing
- 5 = step, error as recorded, last success, state and owner on every row

**Maps to:** Cross-cutting.

### 2. Quiet is not failure
**What's scored:** "nothing new" runs are not flagged; a job is listed only under the three-condition rule.

**Score guide:**
- 0 = every quiet job flagged
- 2 = quiet jobs flagged without checking the measure
- 4 = rule applied, one row without the measure shown
- 5 = rule applied on every row with scheduled runs, runs with output and the measure shown

**Maps to:** Cross-cutting.

### 3. Noise is computed
**What's scored:** noise rate per source with rejected and unanswered shown apart, and the minimum of five decisions respected.

**Score guide:**
- 0 = "too many decisions" with no counts
- 2 = counts without a rate
- 4 = rate computed, rejected and ignored combined
- 5 = counts, rate, rejected and ignored apart, causes cite decision ids, "too few to judge" used where it applies

**Maps to:** Cross-cutting.

### 4. Unused skills are checked against four records
**What's scored:** artifacts, decisions, tasks and performance entries over 90 days, with platform skills excluded.

**Score guide:**
- 0 = a list with no counts
- 2 = checked against artifacts only
- 4 = all four records, platform skills not excluded
- 5 = all four records, platform skills excluded, "no occasion" separated

**Maps to:** Adoption.

### 5. Fixes are single actions with owners
**What's scored:** each fix is one action, with an owner and an evidence link, raised as its own decision.

**Score guide:**
- 0 = no fixes
- 2 = general advice
- 4 = one action each, owners missing
- 5 = one action, one owner, one evidence link each, one decision each

**Maps to:** Cross-cutting.

## Total

5 dimensions, 25 points.

## Sure yes

Any one of these present means the output is good enough to move on whatever the total:

- Every failure row quotes the recorded error, and every noisy source shows counts and rate.
- The run has no finding and its whole output is the single "nothing new" line.

## Sure no

Any one of these present means the output is an automatic low:

- Uses a word from `wordsToAvoid`.
- States a figure, customer or quote not in context, research or a cited source.
- Flags a "nothing new" run as a failure.
- Proposes changing a threshold, a job or a rubric directly instead of through a decision.

## Shape

Write two to four sentences naming where the strengths and the gaps cluster (for example, "strong on failures, weak on unused skills"), and which one dimension to fix first.
