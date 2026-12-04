---
output_type: social-week
audience: any
shipped: true
high: 8
low: 5
---

# Social week rubric

Shipped default. A workspace saves this with `/artemis:rubric` and edits it from there. The saved copy in Quiver wins over this file.

Score each dimension 0 to 5 from the deliverable alone. Add up the total. For routing, the score out of 10 is `total / max * 10`, compared against `high` and `low` above. Then write the shape paragraph.

## Dimensions

### 1. Source anchoring
**What's scored:** every post traces to one Quiver object (calendar slot, content piece, quote, research entry, changelog entry, hypothesis).

**Score guide:**
- 0 = posts have no stated source, or sources are "team idea".
- 2 = half the posts name a source; the rest are generic.
- 4 = every post names a source, one or two are loosely connected to the post.
- 5 = every post names one source with a link or id, and the post says something only that source supports.

**Maps to:** Discovery.

### 2. Native to platform
**What's scored:** the LinkedIn and X versions are written for their platform and stay within its limits.

**Score guide:**
- 0 = same text on both platforms, or a post over its limit.
- 2 = lengths fit but the X post is a clipped LinkedIn post, or the first line of a LinkedIn post does not state the point.
- 4 = each post is shaped for its platform; one minor mismatch (a second link, an unneeded hashtag).
- 5 = each post is shaped for its platform, the first line carries the point, one link with UTMs on the last line, nothing over a limit.

**Maps to:** First Impression.

### 3. Audience specificity
**What's scored:** the posts name a problem in the audience's own words and say who it is for.

**Score guide:**
- 0 = could be posted by any company in any category.
- 2 = names the audience once; the problem is generic.
- 4 = most posts use `customerLanguage` and a concrete situation.
- 5 = every post uses the audience's phrasing, a concrete situation and a stated reader.

**Maps to:** Discovery.

### 4. Claim sourcing
**What's scored:** every factual claim has a row in the claims table with a source in context, research or a cited link.

**Score guide:**
- 0 = figures or customers appear with no source.
- 2 = some claims are sourced; at least one is not.
- 4 = all claims sourced; one source is indirect.
- 5 = all claims sourced to a `proofPoints` entry, research entry or link that allows public use.

**Maps to:** Cross-cutting.

### 5. Voice and vocabulary
**What's scored:** the drafts follow `brandVoice`, use `wordsToUse` where natural, avoid `wordsToAvoid`, and carry no em dashes, hype or closing aphorisms.

**Score guide:**
- 0 = a `wordsToAvoid` word appears, or the tone contradicts `brandVoice`.
- 2 = no banned words, but hype or aphorisms appear in several posts.
- 4 = in voice; one post reads off-voice.
- 5 = in voice throughout; vocabulary matches how the audience writes.

**Maps to:** First Impression.

### 6. Mix and schedule
**What's scored:** the product-promoting share respects the mix rule, no two posts repeat a point, and slots come from history or are marked as proposed without history.

**Score guide:**
- 0 = mostly promotion, or slots are missing or in the past.
- 2 = mix is over the rule, or two posts make the same point.
- 4 = mix and uniqueness hold; slots lack a stated basis for one or two posts.
- 5 = mix holds, every post makes its own point, every slot states its basis (history or "proposed, no history").

**Maps to:** Adoption.

### 7. Skipped options
**What's scored:** the dropped angles are listed with specific reasons and evidence.

**Score guide:**
- 0 = section missing.
- 2 = options listed with reasons like "not a fit".
- 4 = options listed with specific reasons; evidence missing for some.
- 5 = at least two options, each with a specific reason and an evidence link.

**Maps to:** Cross-cutting.

## Total

7 dimensions, 35 points.

## Sure yes

Any one of these present means the output is good enough to move on whatever the total:

- Every post has a source link, a claims table with no empty source cell, and a slot with a stated basis.
- The batch repeats a format the workspace's `learnings` records as working, and every claim is sourced.

## Sure no

Any one of these present means the output is an automatic low:

- Uses a word from `wordsToAvoid`.
- States a figure, customer or quote not in context, research or a cited source.
- Any post is over its platform limit, or has no source.
- The same text appears on both platforms.

## Shape

Write two to four sentences naming where the strengths and the gaps cluster (for example, "strong on sourcing, weak on platform shape"), and which one dimension to fix first.
