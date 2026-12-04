---
output_type: weekly-report
audience: any
shipped: true
high: 8
low: 5
---

# Weekly report rubric

Shipped default. A workspace saves this with `/artemis:rubric` and edits it from there. The saved copy in Quiver wins over this file.

Score each dimension 0 to 5 from the deliverable alone (the artifact and the finding record together). Add up the total. For routing, the score out of 10 is `total / max * 10`, compared against `high` and `low` above. Then write the shape paragraph.

## Dimensions

### 1. Scorecard covers the plan
**What's scored:** every key result in the latest Strategy artifact has a row with this week, last week, change, usual range and source.

**Score guide:**
- 0 = no scorecard, or numbers with no source
- 2 = some measures missing, no ranges
- 4 = all measures present, one without a range check or a source
- 5 = all measures present, each with range check, source and units; missing readings marked "not available" with the source that would supply them

**Maps to:** Cross-cutting.

### 2. Range check is honest
**What's scored:** the usual range follows the stated rule; "not established" is used when fewer than eight earlier readings exist.

**Score guide:**
- 0 = no range, or ranges invented
- 2 = ranges present, rule not followed
- 4 = rule followed, one row unlabelled where it was not established
- 5 = rule followed on every row; not established shown wherever it applies

**Maps to:** Cross-cutting.

### 3. AI visibility from the latest run
**What's scored:** score, trend against the previous run and four weeks back, named-in, engines, top gap, taken from the latest recorded run per set.

**Score guide:**
- 0 = absent, or a score not tied to a run
- 2 = a score without trend or date
- 4 = score, date and trend; engine differences not noted
- 5 = score, date, both trends, named-in, engines, top gap, and a note when engines differ or no run exists

**Maps to:** Discovery.

### 4. Signals are counts with links
**What's scored:** decisions, content, tasks, spend and failed runs are shown as counts with links to the items.

**Score guide:**
- 0 = no signals
- 2 = prose about activity
- 4 = counts without links
- 5 = counts, each with a link, and failed or silent runs listed

**Maps to:** Cross-cutting.

### 5. What moved is evidenced
**What's scored:** only measures outside their usual range or with a recorded event are listed; causes come from recorded events.

**Score guide:**
- 0 = causes asserted without events
- 2 = every measure discussed
- 4 = only unusual measures listed; one cause unevidenced
- 5 = only unusual measures listed, each cause linked to a recorded event or "cause not established"

**Maps to:** Retention.

### 6. Finding record is consistent
**What's scored:** the finding's headline count equals the number of "outside usual" rows, the line holds one number from `noted`, and `produced` lists what was written.

**Score guide:**
- 0 = no finding record
- 2 = record present, fields missing
- 4 = all fields; headline count or line inconsistent with `noted`
- 5 = all fields, headline count equals outside-usual rows, line holds one number from `noted`, failed step null or named

**Maps to:** Cross-cutting.

## Total

6 dimensions, 30 points.

## Sure yes

Any one of these present means the output is good enough to move on whatever the total:

- Every strategy measure has a row with a source and range check, and the headline count equals the number of outside-usual rows.
- The AI visibility section cites the latest run's date and states when engine lists differ.

## Sure no

Any one of these present means the output is an automatic low:

- Uses a word from `wordsToAvoid`.
- States a figure, customer or quote not in context, research or a cited source.
- A number in the scorecard that no recorded metric or connected adapter supplied.
- A verdict word ("good", "bad", "strong", "weak", "disappointing") describing a result.

## Shape

Write two to four sentences naming where the strengths and the gaps cluster (for example, "complete scorecard, no AI visibility trend"), and which one dimension to fix first.
