// Leitner spaced-repetition core.
//
// Pure module: no I/O, no database access, no clock reads. `now` is always
// injected by the caller so that behavior is fully deterministic and
// reproducible under tests (and under the seeded-RNG scheduler built on top
// of this module in the next task).

const DAY = 86_400_000;

export const INTERVALS_MS = [0, 1 * DAY, 3 * DAY, 7 * DAY, 16 * DAY, 35 * DAY];
export const MAX_BOX = 5;

function assertValidConfidence(confidence) {
  if (confidence !== 'sure' && confidence !== 'unsure') {
    throw new Error(`Invalid confidence: ${JSON.stringify(confidence)} (expected 'sure' or 'unsure')`);
  }
}

/**
 * Classify an outcome into one of the four confidence/correctness quadrants.
 */
export function quadrant(correct, confidence) {
  assertValidConfidence(confidence);
  if (correct) {
    return confidence === 'sure' ? 'mastered' : 'fragile';
  }
  return confidence === 'sure' ? 'misconception' : 'known-gap';
}

/**
 * Compute the next Leitner state for an item given the previous state, the
 * outcome of the current attempt, and the current time (injected).
 *
 * prev: { box, dueAt, lastWasMisconception } | null | undefined | {}
 * outcome: { correct: boolean, confidence: 'sure'|'unsure' }
 * now: number (ms epoch)
 *
 * returns a new { box, dueAt, lastWasMisconception } object; never mutates prev.
 */
export function nextState(prev, outcome, now) {
  assertValidConfidence(outcome.confidence);

  const box = prev && typeof prev.box === 'number' ? prev.box : 0;
  const { correct, confidence } = outcome;

  let newBox;
  let lastWasMisconception;
  let dueAt;

  if (correct && confidence === 'sure') {
    newBox = Math.min(MAX_BOX, box + 1);
    lastWasMisconception = 0;
    dueAt = now + INTERVALS_MS[newBox];
  } else if (correct && confidence === 'unsure') {
    newBox = box;
    lastWasMisconception = 0;
    dueAt = now + Math.min(INTERVALS_MS[box], INTERVALS_MS[1]);
  } else if (!correct && confidence === 'unsure') {
    newBox = 0;
    lastWasMisconception = 0;
    dueAt = now + INTERVALS_MS[newBox];
  } else {
    // !correct && confidence === 'sure'
    newBox = 0;
    lastWasMisconception = 1;
    dueAt = now + INTERVALS_MS[newBox];
  }

  return { box: newBox, dueAt, lastWasMisconception };
}
