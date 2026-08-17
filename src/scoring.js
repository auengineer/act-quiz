// Estimates ACT-style 1-36 section and composite scores from this profile's
// recent accuracy.
//
// READ THIS BEFORE CHANGING ANY NUMBER IN THIS FILE.
//
// The real ACT does not convert percent-correct to a scaled score with a
// fixed formula. Every administered form has its OWN raw-to-scale conversion
// table, published with that form, built by equating it against previous
// forms so that a 28 means the same thing across sittings. There is no
// general table, and this app has no access to the ones that exist.
//
// What ANCHORS below is, therefore, is an approximation: a piecewise-linear
// curve fitted through the shape those published tables consistently have --
// steep at the top (the last few raw points are worth several scale points),
// gentler through the middle, and floored at 1. It is close enough to tell a
// student "you are in the mid-20s and the gap to 30 is real", and nowhere
// near precise enough to be treated as a score. Every surface that displays
// these numbers says so; keep it that way.
//
// Two deliberate refusals:
//
//   1. No smoothing. stats.js applies Laplace smoothing to accuracy, which is
//      right for ranking weak topics (it stops a 1-for-1 topic reading as
//      100%) and WRONG here -- it would hand a profile with zero attempts a
//      50% accuracy and a scale score of 19, a number invented out of no
//      evidence at all. This module uses raw correct/total only.
//   2. No score below the sufficiency bar. A section with fewer than 5
//      attempts in the window returns `scale: null`, and any null section
//      makes the composite null too. Partial data produces no composite
//      rather than a composite quietly computed from the sections that
//      happen to have data.

import { domainAccuracies } from './stats.js';

// [percent correct, scaled score]. Monotonic in both columns; the estimator
// interpolates linearly between neighbouring anchors and clamps outside them.
const ANCHORS = [
  [0.00, 1],
  [0.10, 9],
  [0.20, 12],
  [0.30, 15],
  [0.40, 17],
  [0.50, 19],
  [0.55, 20],
  [0.60, 21],
  [0.65, 22],
  [0.70, 24],
  [0.75, 25],
  [0.80, 27],
  [0.85, 29],
  [0.90, 31],
  [0.95, 33],
  [0.98, 35],
  [1.00, 36],
];

export const MIN_SCALE = 1;
export const MAX_SCALE = 36;

// Number of attempts a section needs before it gets a scale score at all.
// Matches the sufficiency bar stats.js uses everywhere else, on purpose: one
// bar, applied consistently, is far easier to explain than two.
export const MIN_ATTEMPTS = 5;

// Percent correct (0..1) -> 1-36, rounded to the nearest whole scale point.
export function scaledScore(percentCorrect) {
  if (!Number.isFinite(percentCorrect)) {
    throw new Error(`scaledScore: expected a finite number, got ${percentCorrect}.`);
  }
  const p = Math.min(1, Math.max(0, percentCorrect));

  for (let i = 0; i < ANCHORS.length - 1; i++) {
    const [p0, s0] = ANCHORS[i];
    const [p1, s1] = ANCHORS[i + 1];
    if (p >= p0 && p <= p1) {
      const t = p1 === p0 ? 0 : (p - p0) / (p1 - p0);
      const raw = s0 + t * (s1 - s0);
      return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(raw)));
    }
  }
  return MAX_SCALE; // p === 1 exactly, handled by the loop, but be explicit
}

// ACT rounds a composite of .5 UP (a 25.5 average is reported as 26), which
// is what Math.round already does for positive numbers. Named so the rule is
// visible rather than an incidental property of the rounding function.
function roundComposite(mean) {
  return Math.round(mean);
}

// Per-section estimates plus the composite, for the dashboard.
//
// `sections` is always the full list in catalog order, including sections
// with no data -- the dashboard needs to show "English: not enough data yet"
// rather than silently omit the row.
export function estimateScores(db, profileId, bank, catalog, opts = {}) {
  const accuracies = domainAccuracies(db, profileId, bank, catalog, opts);

  const sections = [];
  for (const domain of catalog.domains.values()) {
    const stats = accuracies.get(domain.id);
    const total = stats ? stats.total : 0;
    const correct = stats ? stats.correct : 0;
    const sufficient = total >= MIN_ATTEMPTS;
    sections.push({
      id: domain.id,
      name: domain.name,
      correct,
      total,
      sufficient,
      // Raw, unsmoothed -- see the file header.
      percentCorrect: total > 0 ? correct / total : null,
      scale: sufficient ? scaledScore(correct / total) : null,
    });
  }

  const scored = sections.filter((s) => s.scale !== null);
  const complete = scored.length === sections.length && sections.length > 0;

  return {
    sections,
    // Composite is the mean of the three section scores, rounded -- the same
    // way ACT computes it. Null unless EVERY section has one.
    composite: complete ? roundComposite(scored.reduce((a, s) => a + s.scale, 0) / scored.length) : null,
    sufficient: complete,
    scoredSections: scored.length,
    totalSections: sections.length,
  };
}
