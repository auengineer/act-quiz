import { test } from 'node:test';
import assert from 'node:assert';
import { grade, correctResponse } from '../src/grading.js';
import { loadCatalog } from '../src/content/catalog.js';
import { loadBank } from '../src/content/loader.js';

const mc = { type: 'multiple_choice', options: [
  { text: 'A', correct: false }, { text: 'B', correct: true },
  { text: 'C', correct: false }, { text: 'D', correct: false }] };

test('multiple_choice grades exact selection', () => {
  assert.strictEqual(grade(mc, { choice: 1 }), true);
  assert.strictEqual(grade(mc, { choice: 0 }), false);
  assert.strictEqual(grade(mc, { choice: 3 }), false);
});

const mr = { type: 'multiple_response', options: [
  { text: 'A', correct: true }, { text: 'B', correct: true },
  { text: 'C', correct: false }, { text: 'D', correct: false }, { text: 'E', correct: false }] };

test('RELEASE BLOCKER: multiple_response gives no partial credit', () => {
  assert.strictEqual(grade(mr, { choices: [1, 0] }), true);   // order-insensitive
  assert.strictEqual(grade(mr, { choices: [0] }), false);     // subset -> wrong
  assert.strictEqual(grade(mr, { choices: [0, 1, 2] }), false); // superset -> wrong
  assert.strictEqual(grade(mr, { choices: [] }), false);      // empty -> wrong
  assert.strictEqual(grade(mr, { choices: [2, 3] }), false);  // right count, wrong items
});

test('multiple_response collapses duplicate submissions of the same index', () => {
  assert.strictEqual(grade(mr, { choices: [0, 1, 1] }), true);
  assert.strictEqual(grade(mr, { choices: [0, 0] }), false);
});

const bl = { type: 'build_list', steps: [{ text: 'first' }, { text: 'second' }, { text: 'third' }] };

test('RELEASE BLOCKER: build_list requires the exact sequence', () => {
  assert.strictEqual(grade(bl, { order: [0, 1, 2] }), true);
  assert.strictEqual(grade(bl, { order: [0, 2, 1] }), false);  // one swap -> wrong
  assert.strictEqual(grade(bl, { order: [0, 1] }), false);     // incomplete -> wrong
  assert.strictEqual(grade(bl, { order: [0, 1, 2, 2] }), false); // extra -> wrong
  assert.strictEqual(grade(bl, { order: [2, 1, 0] }), false);
});

const dd = { type: 'drag_drop',
  categories: [{ id: 'immediate' }, { id: 'delayed' }],
  items: [{ category: 'immediate' }, { category: 'immediate' },
          { category: 'delayed' }, { category: 'delayed' }] };

test('drag_drop requires every item placed correctly', () => {
  assert.strictEqual(grade(dd, { placements: { 0:'immediate',1:'immediate',2:'delayed',3:'delayed' } }), true);
  assert.strictEqual(grade(dd, { placements: { 0:'immediate',1:'immediate',2:'delayed',3:'immediate' } }), false);
  assert.strictEqual(grade(dd, { placements: { 0:'immediate',1:'immediate',2:'delayed' } }), false); // unplaced
  assert.strictEqual(grade(dd, { placements: { 0:'immediate',1:'immediate',2:'delayed',3:'delayed',4:'delayed' } }), false); // extra key
  assert.strictEqual(grade(dd, { placements: { 0:'ghost',1:'immediate',2:'delayed',3:'delayed' } }), false); // unknown category
});

const ot = { type: 'options_table',
  columns: [{ id: 'indicated' }, { id: 'contraindicated' }],
  rows: [{ answer: 'indicated' }, { answer: 'contraindicated' }, { answer: 'indicated' }] };

test('options_table requires every row correct', () => {
  assert.strictEqual(grade(ot, { answers: { 0:'indicated',1:'contraindicated',2:'indicated' } }), true);
  assert.strictEqual(grade(ot, { answers: { 0:'indicated',1:'indicated',2:'indicated' } }), false);
  assert.strictEqual(grade(ot, { answers: { 0:'indicated',1:'contraindicated' } }), false); // unanswered
  assert.strictEqual(grade(ot, { answers: { 0:'indicated',1:'contraindicated',2:'ghost' } }), false); // unknown column
});

test('malformed or missing responses grade false rather than throwing', () => {
  const cases = [
    [mc, {}], [mc, null], [mc, undefined], [mc, { choice: 'x' }], [mc, { choice: -1 }],
    [mc, { choice: 99 }], [mc, 'nope'],
    [mr, { choices: 'nope' }], [mr, {}], [mr, { choices: [99] }], [mr, { choices: null }],
    [bl, { order: null }], [bl, {}], [bl, { order: 'abc' }], [bl, { order: [0, 1, 99] }],
    [dd, {}], [dd, { placements: null }], [dd, { placements: 'x' }], [dd, { placements: [] }],
    [ot, { answers: [] }], [ot, {}], [ot, { answers: null }],
  ];
  for (const [q, r] of cases) {
    assert.strictEqual(grade(q, r), false,
      `expected false for ${q.type} with ${JSON.stringify(r)}`);
  }
});

test('correctResponse round-trips through grade for every synthetic type', () => {
  for (const q of [mc, mr, bl, dd, ot])
    assert.strictEqual(grade(q, correctResponse(q)), true, `failed for ${q.type}`);
});

test('correctResponse round-trips for every question in the real bank', () => {
  const bank = loadBank('content/questions', loadCatalog());
  for (const q of bank)
    assert.strictEqual(grade(q, correctResponse(q)), true,
      `${q.id} (${q.type}) failed to round-trip`);
});

test('grade throws on an unknown item type', () => {
  assert.throws(() => grade({ type: 'essay' }, {}), /essay/);
  assert.throws(() => grade({ type: undefined }, {}));
});

test('grade does not mutate the question or the response', () => {
  const q = structuredClone(mr);
  const r = { choices: [1, 0] };
  const qBefore = JSON.stringify(q);
  const rBefore = JSON.stringify(r);
  grade(q, r);
  assert.strictEqual(JSON.stringify(q), qBefore, 'question was mutated');
  assert.strictEqual(JSON.stringify(r), rBefore, 'response was mutated');
});
