---
output_type: marketing-plan
audience: any
shipped: true
high: 8
low: 5
---

# Marketing plan rubric

Shipped default. A workspace saves this with `/artemis:rubric` and edits it from there. The saved copy in Quiver wins over this file.

This rubric scores the plan, not the company. `current-state-rubric.md` scores the company in Section 3 and its total is reported beside this one, never added to it. The dimensions come from the skill's own "What every plan must customize" list and "Quality bar".

Score each dimension 0 to 5 from the plan alone. Add up the total. For routing, the score out of 10 is `total / max * 10`, compared against `high` and `low` above. Then write the shape paragraph.

## Dimensions

### 1. Customization
**What's scored:** whether the plan uses the client's exact budget, unit economics, team, channels and history, per the nine items in "What every plan must customize".

**Score guide:**
- 0 = could be handed to any company in the category
- 2 = budget and team named, but unit economics, current channels or past work missing
- 4 = at least seven of the nine items appear with the client's own figures, each with a source
- 5 = all nine items, blended CAC counted with salaries, content, tools and retainers, and past work the team is proud of acknowledged before the plan builds on it

**Maps to:** Cross-cutting.

### 2. AARRR coverage
**What's scored:** whether every move names the stage it serves and all five stages are addressed, including a binding-constraint stage.

**Score guide:**
- 0 = a tactic list with no stages
- 2 = stages named for some moves, or a stage left out without saying so
- 4 = every move names its stage, all five stages covered, and the binding constraint named
- 5 = as 4, plus a stage that is out of scope for the period says so in one line, and the client type's archetype (B2B SaaS, D2C app, hardware, marketplace, developer tool) shapes each stage

**Maps to:** Cross-cutting.

### 3. Evidence
**What's scored:** whether every recommendation is anchored in client data, and the current state is scored from named materials.

**Score guide:**
- 0 = recommendations from category folklore
- 2 = some data cited, with unsourced figures or a current-state score with no materials named
- 4 = each recommendation cites a Quiver field, research entry, metric or supplied figure; Section 3 states "scored from materials" or the date of the prior audit
- 5 = as 4, plus uncomfortable metrics (for example churn) named plainly and the market sized with visible math and stated assumptions

**Maps to:** Cross-cutting.

### 4. Sequencing and ownership
**What's scored:** whether the 90-day section assigns owners and fits the team's real capacity.

**Score guide:**
- 0 = tactics listed with no order
- 2 = an order, but moves have no owner, or they need more people than the team has
- 4 = each move has an owner, a week range and a dependency, within the team's hours
- 5 = as 4, plus the first two weeks unblock what is stuck, and each move maps to a `create_task`

**Maps to:** Cross-cutting.

### 5. Budget and funding honesty
**What's scored:** whether the plan spends only budget that exists and says what each funding milestone unlocks.

**Score guide:**
- 0 = paid channels planned with no budget to fund them
- 2 = a budget total with no breakdown, or unlocks stated without the tier
- 4 = budget by line, a tier from `funding-stage-unlocks.md`, paid work gated on the unlock, the unlock named for each milestone
- 5 = as 4, plus the budget math reconciled (starting base retained, replaced losses and net growth counted) and the 70/20/10 split across current, next and experimental work

**Maps to:** Revenue.

### 6. Idea bank and skipped options
**What's scored:** whether the plan shows what it will not do, and why.

**Score guide:**
- 0 = no idea bank
- 2 = ideas listed with no status
- 4 = all 139 ideas carry an AARRR stage and a client-specific status, and skipped ones have reasons
- 5 = as 4, with skips tied to brand fit, team size or budget, and an "audition, not auction" order for the experimental ideas

**Maps to:** Acquisition.

### 7. Ops stack
**What's scored:** whether each move names the skill that executes it and the tool that makes it doable.

**Score guide:**
- 0 = no skills or tools named
- 2 = skills named for some moves, no tools
- 4 = every move names an Artemis skill and the adapter category or tool behind it
- 5 = as 4, plus the RACI for in-house, agency and Artemis work, and what each funding stage adds to the stack

**Maps to:** Cross-cutting.

### 8. Open decisions and summary
**What's scored:** whether the executive summary stands alone and open items are explicit.

**Score guide:**
- 0 = no summary, or open items glossed over
- 2 = a summary that needs the rest of the plan, or open decisions without a recommended answer
- 4 = a summary readable in 60 seconds, open decisions each with a recommended answer, unknown CAC listed first
- 5 = as 4, plus the summary can be lifted into an investor update and each open decision that only a person can answer names who answers it

**Maps to:** Cross-cutting.

## Total

8 dimensions, 40 points.

## Sure yes

Any one of these present means the output is good enough to move on whatever the total:

- Every move names its AARRR stage, an owner, an executing skill and a tool, and no paid move is funded from a budget that does not exist.
- The plan states blended CAC with its inputs, or lists unknown CAC as the first open decision with an `answer` decision raised.

## Sure no

Any one of these present means the output is an automatic low:

- Uses a word from `wordsToAvoid`.
- States a figure, customer or quote not in context, research or a cited source.
- Plans paid spend before the budget or round that funds it exists, or fills the plan with generic moves ("build a community", "improve SEO") that have no mechanism, owner or leading indicator.
- Writes the plan to a local file path or pushes it to a repository without a decision.

## Shape

Write two to four sentences naming where the strengths and the gaps cluster (for example, "strong on evidence, weak on sequencing"), and which one dimension to fix first.
