import { test } from 'node:test';
import assert from 'node:assert';
import { nextState, quadrant, INTERVALS_MS, MAX_BOX } from '../src/leitner.js';

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
const fresh = { box: 0, dueAt: null, lastWasMisconception: 0 };

test('intervals follow the specified schedule', () => {
  assert.deepStrictEqual(INTERVALS_MS,
    [0, 1 * DAY, 3 * DAY, 7 * DAY, 16 * DAY, 35 * DAY]);
  assert.strictEqual(MAX_BOX, 5);
  assert.strictEqual(INTERVALS_MS.length, MAX_BOX + 1);
});

test('quadrant maps all four outcome combinations', () => {
  assert.strictEqual(quadrant(true,  'sure'),   'mastered');
  assert.strictEqual(quadrant(true,  'unsure'), 'fragile');
  assert.strictEqual(quadrant(false, 'unsure'), 'known-gap');
  assert.strictEqual(quadrant(false, 'sure'),   'misconception');
});

test('correct + sure promotes one box and schedules at the new interval', () => {
  const s = nextState(fresh, { correct: true, confidence: 'sure' }, NOW);
  assert.strictEqual(s.box, 1);
  assert.strictEqual(s.dueAt, NOW + DAY);
  assert.strictEqual(s.lastWasMisconception, 0);
});

test('promotion stops at MAX_BOX', () => {
  const s = nextState({ box: MAX_BOX, dueAt: NOW, lastWasMisconception: 0 },
                      { correct: true, confidence: 'sure' }, NOW);
  assert.strictEqual(s.box, MAX_BOX);
  assert.strictEqual(s.dueAt, NOW + INTERVALS_MS[MAX_BOX]);
});

test('correct + unsure holds the box and re-dues within a day', () => {
  const s = nextState({ box: 4, dueAt: NOW, lastWasMisconception: 0 },
                      { correct: true, confidence: 'unsure' }, NOW);
  assert.strictEqual(s.box, 4, 'box must not advance on an uncertain answer');
  assert.strictEqual(s.dueAt, NOW + DAY, 'a lucky guess at box 4 must not wait 16 days');
});

test('correct + unsure at box 0 still re-dues within the same session', () => {
  const s = nextState(fresh, { correct: true, confidence: 'unsure' }, NOW);
  assert.strictEqual(s.box, 0);
  assert.strictEqual(s.dueAt, NOW, 'box 0 interval is 0, not a day');
});

test('wrong + unsure resets to box 0 without flagging misconception', () => {
  const s = nextState({ box: 4, dueAt: NOW, lastWasMisconception: 0 },
                      { correct: false, confidence: 'unsure' }, NOW);
  assert.strictEqual(s.box, 0);
  assert.strictEqual(s.lastWasMisconception, 0);
  assert.strictEqual(s.dueAt, NOW);
});

test('wrong + sure resets to box 0 AND flags misconception', () => {
  const s = nextState({ box: 4, dueAt: NOW, lastWasMisconception: 0 },
                      { correct: false, confidence: 'sure' }, NOW);
  assert.strictEqual(s.box, 0);
  assert.strictEqual(s.lastWasMisconception, 1);
});

test('a later correct+sure answer clears the misconception flag', () => {
  const s = nextState({ box: 0, dueAt: NOW, lastWasMisconception: 1 },
                      { correct: true, confidence: 'sure' }, NOW);
  assert.strictEqual(s.lastWasMisconception, 0);
});

test('a later correct+unsure answer also clears the misconception flag', () => {
  const s = nextState({ box: 2, dueAt: NOW, lastWasMisconception: 1 },
                      { correct: true, confidence: 'unsure' }, NOW);
  assert.strictEqual(s.lastWasMisconception, 0,
    'answering correctly, even uncertainly, means the misconception no longer holds');
});

test('a repeated wrong+sure keeps the misconception flag set', () => {
  const s = nextState({ box: 0, dueAt: NOW, lastWasMisconception: 1 },
                      { correct: false, confidence: 'sure' }, NOW);
  assert.strictEqual(s.lastWasMisconception, 1);
  assert.strictEqual(s.box, 0);
});

test('accepts a missing prior state as a fresh item', () => {
  for (const prev of [undefined, null, {}]) {
    const s = nextState(prev, { correct: true, confidence: 'sure' }, NOW);
    assert.strictEqual(s.box, 1, `failed for prev=${JSON.stringify(prev)}`);
    assert.strictEqual(s.dueAt, NOW + DAY);
  }
});

test('throws on an invalid confidence value', () => {
  assert.throws(() => nextState(fresh, { correct: true, confidence: 'maybe' }, NOW),
    /confidence/i);
  assert.throws(() => quadrant(true, 'maybe'), /confidence/i);
});

test('does not mutate the previous state', () => {
  const prev = { box: 2, dueAt: NOW, lastWasMisconception: 1 };
  const before = JSON.stringify(prev);
  nextState(prev, { correct: false, confidence: 'sure' }, NOW);
  assert.strictEqual(JSON.stringify(prev), before);
});

test('is pure with respect to time — same inputs give same outputs', () => {
  const a = nextState(fresh, { correct: true, confidence: 'sure' }, NOW);
  const b = nextState(fresh, { correct: true, confidence: 'sure' }, NOW);
  assert.deepStrictEqual(a, b);
});
