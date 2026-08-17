// Blueprint-proportional sampling: draws a question set whose section mix
// matches the ACT's own (content/catalog/domains.yaml).
//
// `blueprintTargets` allocates a per-section question count for a set of size
// `n`, proportional to each section's percentage midpoint.
// `sampleBlueprint` draws the actual questions per section via the scheduler's
// `selectSet`, backfills bank-wide when a section falls short, and then nudges
// the difficulty mix toward the target spread -- but only via same-section
// swaps, since the section distribution is the hard constraint and the
// difficulty spread is the soft one.
//
// Why difficulty is the soft constraint: a real ACT section is not a flat
// difficulty draw. Each one ramps, and roughly a quarter of the items in it
// are the hard ones that actually separate a 28 from a 34. Left to the
// scheduler alone, a blueprint draw skews toward whatever the user is
// currently weak on, which in practice means a set that is either far easier
// or far harder than the test being simulated. This pass corrects that
// without ever disturbing the section counts.

import { scoreQuestion, selectSet } from './scheduler.js';

// Share of a drawn set that should sit at each difficulty tier. Approximates
// the ramp of a real ACT section: a solid easy opening, a medium bulk, and a
// hard tail. Keys are the `difficulty` values the content schema allows.
export const DIFFICULTY_MIX = { 1: 0.30, 2: 0.45, 3: 0.25 };

// Exact section composition of one full enhanced-ACT multiple-choice sitting.
// The real test has fixed section lengths, so a mock exam uses these counts
// verbatim rather than apportioning percentages -- 131 questions apportioned
// by the blueprint midpoints would land near these numbers but not on them,
// and "near" is the wrong answer when the true value is published and exact.
export const MOCK_SECTION_COUNTS = { english: 50, math: 45, reading: 36 };
export const MOCK_TOTAL = Object.values(MOCK_SECTION_COUNTS).reduce((a, b) => a + b, 0); // 131

function domainId(d) {
  return d.id;
}

// Allocate `n` across sections proportional to each section's percentage
// midpoint, using largest-remainder apportionment with a deterministic
// (section id) tie-break, then guaranteeing every section at least 1 once
// n is at least as large as the number of sections.
export function blueprintTargets(catalog, n) {
  const domains = [...catalog.domains.values()];
  const mids = domains.map((d) => (d.minPct + d.maxPct) / 2);
  const sumMid = mids.reduce((a, b) => a + b, 0);

  const raw = mids.map((m) => (n * m) / sumMid);
  const counts = raw.map((r) => Math.floor(r));
  const used = counts.reduce((a, b) => a + b, 0);
  let remainder = n - used;

  const byFrac = domains
    .map((d, i) => ({ i, id: domainId(d), frac: raw[i] - counts[i] }))
    .sort((a, b) => b.frac - a.frac || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (let k = 0; k < remainder; k++) {
    counts[byFrac[k].i]++;
  }

  if (n >= domains.length) {
    let zeroIdx = counts.findIndex((c) => c === 0);
    while (zeroIdx !== -1) {
      let maxI = -1;
      for (let i = 0; i < counts.length; i++) {
        if (counts[i] <= 1) continue;
        if (
          maxI === -1 ||
          counts[i] > counts[maxI] ||
          (counts[i] === counts[maxI] && domains[i].id < domains[maxI].id)
        ) {
          maxI = i;
        }
      }
      // Guaranteed to exist: sum(counts) === n >= domains.length, so if any
      // section is at 0, pigeonhole guarantees another is > 1.
      counts[maxI]--;
      counts[zeroIdx]++;
      zeroIdx = counts.findIndex((c) => c === 0);
    }
  }

  const result = new Map();
  domains.forEach((d, i) => result.set(d.id, counts[i]));
  return result;
}

function idCompare(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// How many items of each difficulty tier a set of `count` should contain.
// Floors each share so the targets never sum above `count`; the leftover is
// deliberately unconstrained, which is what lets the scheduler keep the last
// couple of slots for whatever the user most needs to see.
function difficultyTargets(count) {
  const targets = new Map();
  for (const [tier, share] of Object.entries(DIFFICULTY_MIX)) {
    targets.set(Number(tier), Math.floor(share * count));
  }
  return targets;
}

// Move the drawn set toward `difficultyTargets` by repeatedly swapping the
// weakest-scoring item from an over-represented tier for the best-scoring
// unpicked item from an under-represented one, WITHIN THE SAME SECTION.
// Returns the (possibly reordered) scored entries.
//
// Every swap is same-section by construction, so the section counts this
// function receives are exactly the section counts it returns. That is the
// whole reason the search is structured as "find a donor tier, then find a
// same-section recipient" rather than the simpler "find the globally best
// candidate anywhere in the bank": a cross-section swap would silently trade a
// hard constraint for a soft one.
function balanceDifficulty(pickedScored, bank, pickedIds, ctx, now, rng, weights) {
  const count = pickedScored.length;
  const targets = difficultyTargets(count);

  const tally = () => {
    const t = new Map([[1, 0], [2, 0], [3, 0]]);
    for (const p of pickedScored) t.set(p.q.difficulty, (t.get(p.q.difficulty) || 0) + 1);
    return t;
  };

  // Bounded by the set size: each iteration either performs a swap that
  // strictly reduces total shortfall, or breaks out. A bank with no room to
  // improve (every section one-note in difficulty) exits on the first pass.
  for (let iter = 0; iter < count; iter++) {
    const counts = tally();

    const short = [...targets.entries()]
      .filter(([tier, want]) => (counts.get(tier) || 0) < want)
      .sort((a, b) => (b[1] - (counts.get(b[0]) || 0)) - (a[1] - (counts.get(a[0]) || 0)) || a[0] - b[0]);
    if (short.length === 0) break;

    // Only a tier that is ABOVE its target may donate. Tiers with no target
    // of their own (the unconstrained leftover) count as donatable, since
    // taking from them is exactly how the leftover gets spent.
    const canDonate = (tier) => (counts.get(tier) || 0) > (targets.get(tier) || 0);

    let swapped = false;
    for (const [wantTier] of short) {
      const donors = pickedScored
        .filter((p) => p.q.difficulty !== wantTier && canDonate(p.q.difficulty))
        .sort((a, b) => a.score - b.score || idCompare(a.q, b.q));

      for (const donor of donors) {
        const candidates = bank.filter(
          (q) => q.domain === donor.q.domain && q.difficulty === wantTier && !pickedIds.has(q.id)
        );
        if (candidates.length === 0) continue;

        const best = candidates
          .map((q) => ({ q, score: scoreQuestion(q, ctx, now, rng, weights) }))
          .sort((a, b) => b.score - a.score || idCompare(a.q, b.q))[0];

        const idx = pickedScored.indexOf(donor);
        pickedIds.delete(donor.q.id);
        pickedIds.add(best.q.id);
        pickedScored[idx] = best;
        swapped = true;
        break;
      }
      if (swapped) break;
    }

    if (!swapped) break; // no improving same-section swap exists; stop rather than force one.
  }

  return pickedScored;
}

export function sampleBlueprint(bank, ctx, catalog, opts) {
  const { count, now, rng, weights, sectionCounts } = opts;

  if (bank.length < count) {
    throw new Error(
      `sampleBlueprint: insufficient questions in bank (${bank.length}) to satisfy requested count (${count}).`
    );
  }

  // `sectionCounts` (mock mode) overrides proportional apportionment with the
  // ACT's own fixed section lengths. Any section the caller does not name
  // falls back to its apportioned target, so a partial override is still a
  // complete allocation.
  const apportioned = blueprintTargets(catalog, count);
  const targets = new Map(apportioned);
  if (sectionCounts) {
    for (const [id, n] of Object.entries(sectionCounts)) {
      if (targets.has(id)) targets.set(id, n);
    }
  }

  const picked = [];
  const pickedIds = new Set();

  // Sections are drawn in catalog order (English, Math, Reading) and the
  // result is NOT reshuffled, so a mock exam is delivered section by section
  // the way the real test is administered, rather than interleaved.
  for (const d of catalog.domains.values()) {
    const target = targets.get(d.id);
    const selected = selectSet(bank, ctx, {
      count: target,
      filter: (q) => q.domain === d.id,
      now,
      rng,
      weights,
    });
    for (const q of selected) {
      picked.push(q);
      pickedIds.add(q.id);
    }
  }

  const stillNeeded = count - picked.length;
  if (stillNeeded > 0) {
    const backfill = selectSet(bank, ctx, {
      count: stillNeeded,
      filter: (q) => !pickedIds.has(q.id),
      now,
      rng,
      weights,
    });
    for (const q of backfill) {
      picked.push(q);
      pickedIds.add(q.id);
    }
  }

  const pickedScored = picked.map((q) => ({ q, score: scoreQuestion(q, ctx, now, rng, weights) }));
  balanceDifficulty(pickedScored, bank, pickedIds, ctx, now, rng, weights);

  return pickedScored.map((p) => p.q);
}
