import { test } from 'node:test';
import assert from 'node:assert';
import { loadCatalog } from '../src/content/catalog.js';
import { validateQuestion, validateBank } from '../src/content/validate.js';

const catalog = loadCatalog();
const JOB_TASK = catalog.domains.get('english').jobTasks[0].id;

function validQuestion(over = {}) {
  return {
    id: 'test-001', type: 'multiple_choice',
    domain: 'english', job_task: JOB_TASK,
    knowledge: ['punctuation'], difficulty: 2,
    stem: 'Which choice best corrects the underlined portion?',
    reference: 'ACT test description — English',
    options: [
      { text: 'A', correct: true,  rationale: 'Right because.' },
      { text: 'B', correct: false, rationale: 'Wrong because.' },
      { text: 'C', correct: false, rationale: 'Wrong because.' },
      { text: 'D', correct: false, rationale: 'Wrong because.' },
    ],
    ...over,
  };
}

test('a well-formed question produces no errors', () => {
  assert.deepStrictEqual(validateQuestion(validQuestion(), catalog, 'f.yaml'), []);
});

test('rejects a missing or blank id', () => {
  const missing = validQuestion();
  delete missing.id;
  assert.ok(validateQuestion(missing, catalog, 'f.yaml').length > 0);

  assert.ok(validateQuestion(validQuestion({ id: '   ' }), catalog, 'f.yaml').length > 0);
});

test('rejects an unknown section', () => {
  const errs = validateQuestion(validQuestion({ domain: 'science' }), catalog, 'f.yaml');
  assert.match(errs.join(' '), /domain/);
});

test('rejects a reporting category belonging to a different section', () => {
  const foreign = catalog.domains.get('math').jobTasks[0].id;
  const errs = validateQuestion(validQuestion({ job_task: foreign }), catalog, 'f.yaml');
  assert.match(errs.join(' '), /job_task/);
});

test('rejects a job_task that does not resolve to any section', () => {
  const errs = validateQuestion(
    validQuestion({ job_task: 'no-such-job-task-anywhere' }), catalog, 'f.yaml');
  assert.match(errs.join(' '), /job_task/);
});

test('rejects an unknown knowledge tag', () => {
  const errs = validateQuestion(validQuestion({ knowledge: ['nope'] }), catalog, 'f.yaml');
  assert.match(errs.join(' '), /knowledge/);
});

test('requires at least one knowledge tag', () => {
  assert.ok(validateQuestion(validQuestion({ knowledge: [] }), catalog, 'f.yaml').length > 0);
});

test('rejects a bad difficulty', () => {
  assert.ok(validateQuestion(validQuestion({ difficulty: 5 }), catalog, 'f.yaml').length > 0);
  assert.ok(validateQuestion(validQuestion({ difficulty: 0 }), catalog, 'f.yaml').length > 0);
});

test('accepts a subtopic knowledge tag alongside its area', () => {
  assert.deepStrictEqual(
    validateQuestion(validQuestion({ knowledge: ['punctuation', 'commas'] }), catalog, 'f.yaml'), []);
});

// Subtopics alone would leave the dashboard's knowledge heatmap with an empty
// parent row above a populated child cell -- see validate.js Rule 4.
test('rejects a question tagged ONLY with subtopics', () => {
  const errs = validateQuestion(validQuestion({ knowledge: ['commas'] }), catalog, 'f.yaml');
  assert.match(errs.join(' '), /top-level area/);
});

test('multiple_choice accepts 4 options (English/Reading) or 5 (Math)', () => {
  const fourOpts = validQuestion();
  assert.deepStrictEqual(validateQuestion(fourOpts, catalog, 'f.yaml'), []);

  const fiveOpts = validQuestion();
  fiveOpts.options.push({ text: 'E', correct: false, rationale: 'Wrong because.' });
  assert.deepStrictEqual(validateQuestion(fiveOpts, catalog, 'f.yaml'), []);
});

test('multiple_choice rejects 3 or 6 options, and anything but exactly 1 correct', () => {
  const threeOpts = validQuestion();
  threeOpts.options.pop();
  assert.ok(validateQuestion(threeOpts, catalog, 'f.yaml').length > 0);

  const sixOpts = validQuestion();
  sixOpts.options.push({ text: 'E', correct: false, rationale: 'Wrong.' });
  sixOpts.options.push({ text: 'F', correct: false, rationale: 'Wrong.' });
  assert.ok(validateQuestion(sixOpts, catalog, 'f.yaml').length > 0);

  const twoCorrect = validQuestion();
  twoCorrect.options[1].correct = true;
  assert.ok(validateQuestion(twoCorrect, catalog, 'f.yaml').length > 0);

  const noneCorrect = validQuestion();
  noneCorrect.options[0].correct = false;
  assert.ok(validateQuestion(noneCorrect, catalog, 'f.yaml').length > 0);
});

test('every option must carry a non-empty rationale', () => {
  const q = validQuestion();
  q.options[2].rationale = '';
  assert.match(validateQuestion(q, catalog, 'f.yaml').join(' '), /rationale/);
});

test('every option must carry non-empty text', () => {
  const q = validQuestion();
  q.options[2].text = '   ';
  assert.ok(validateQuestion(q, catalog, 'f.yaml').length > 0);
});

test('multiple_response requires 5-6 options with 2-3 correct', () => {
  const mk = (n, correct) => validQuestion({
    type: 'multiple_response',
    options: Array.from({ length: n }, (_, i) => ({
      text: `O${i}`, correct: i < correct, rationale: 'Because.',
    })),
  });
  assert.deepStrictEqual(validateQuestion(mk(5, 2), catalog, 'f.yaml'), []);
  assert.deepStrictEqual(validateQuestion(mk(6, 3), catalog, 'f.yaml'), []);
  assert.ok(validateQuestion(mk(4, 2), catalog, 'f.yaml').length > 0); // too few options
  assert.ok(validateQuestion(mk(7, 2), catalog, 'f.yaml').length > 0); // too many options
  assert.ok(validateQuestion(mk(5, 1), catalog, 'f.yaml').length > 0); // too few correct
  assert.ok(validateQuestion(mk(5, 4), catalog, 'f.yaml').length > 0); // too many correct
});

test('build_list requires at least 3 steps and a question-level rationale', () => {
  const ok = validQuestion({ type: 'build_list', options: undefined,
    steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }], rationale: 'Order matters.' });
  assert.deepStrictEqual(validateQuestion(ok, catalog, 'f.yaml'), []);

  assert.ok(validateQuestion({ ...ok, steps: [{ text: 'a' }, { text: 'b' }] },
    catalog, 'f.yaml').length > 0);
  assert.ok(validateQuestion({ ...ok, rationale: '' }, catalog, 'f.yaml').length > 0);
  assert.ok(validateQuestion({ ...ok, steps: [{ text: 'a' }, { text: '' }, { text: 'c' }] },
    catalog, 'f.yaml').length > 0);
});

test('drag_drop requires >=2 categories, >=4 items, and every category used', () => {
  const base = {
    type: 'drag_drop', options: undefined,
    categories: [{ id: 'noun', label: 'Noun' }, { id: 'verb', label: 'Verb' }],
    items: [
      { text: 'i1', category: 'noun', rationale: 'r' },
      { text: 'i2', category: 'noun', rationale: 'r' },
      { text: 'i3', category: 'verb', rationale: 'r' },
      { text: 'i4', category: 'verb', rationale: 'r' },
    ],
  };
  assert.deepStrictEqual(validateQuestion(validQuestion(base), catalog, 'f.yaml'), []);

  const unused = structuredClone(base);
  unused.items.forEach(i => { i.category = 'noun'; });
  assert.ok(validateQuestion(validQuestion(unused), catalog, 'f.yaml').length > 0);

  const unknownCat = structuredClone(base);
  unknownCat.items[0].category = 'ghost';
  assert.ok(validateQuestion(validQuestion(unknownCat), catalog, 'f.yaml').length > 0);

  const oneCat = structuredClone(base);
  oneCat.categories = [{ id: 'noun', label: 'Noun' }];
  oneCat.items.forEach(i => { i.category = 'noun'; });
  assert.ok(validateQuestion(validQuestion(oneCat), catalog, 'f.yaml').length > 0);

  const threeItems = structuredClone(base);
  threeItems.items.pop();
  assert.ok(validateQuestion(validQuestion(threeItems), catalog, 'f.yaml').length > 0);

  const noRationale = structuredClone(base);
  noRationale.items[0].rationale = '';
  assert.match(validateQuestion(validQuestion(noRationale), catalog, 'f.yaml').join(' '), /rationale/);
});

test('options_table requires >=2 columns and >=3 rows with resolvable answers', () => {
  const base = {
    type: 'options_table', options: undefined,
    columns: [{ id: 'correct-usage', label: 'Correct' }, { id: 'incorrect-usage', label: 'Incorrect' }],
    rows: [
      { text: 'r1', answer: 'correct-usage', rationale: 'r' },
      { text: 'r2', answer: 'incorrect-usage', rationale: 'r' },
      { text: 'r3', answer: 'correct-usage', rationale: 'r' },
    ],
  };
  assert.deepStrictEqual(validateQuestion(validQuestion(base), catalog, 'f.yaml'), []);

  const badAnswer = structuredClone(base);
  badAnswer.rows[0].answer = 'ghost';
  assert.ok(validateQuestion(validQuestion(badAnswer), catalog, 'f.yaml').length > 0);

  const twoRows = structuredClone(base);
  twoRows.rows.pop();
  assert.ok(validateQuestion(validQuestion(twoRows), catalog, 'f.yaml').length > 0);

  const oneCol = structuredClone(base);
  oneCol.columns = [{ id: 'correct-usage', label: 'Correct' }];
  oneCol.rows.forEach(r => { r.answer = 'correct-usage'; });
  assert.ok(validateQuestion(validQuestion(oneCol), catalog, 'f.yaml').length > 0);
});

test('options_table row must carry a non-empty rationale', () => {
  const base = {
    type: 'options_table', options: undefined,
    columns: [{ id: 'correct-usage', label: 'Correct' }, { id: 'incorrect-usage', label: 'Incorrect' }],
    rows: [
      { text: 'r1', answer: 'correct-usage', rationale: 'r' },
      { text: 'r2', answer: 'incorrect-usage', rationale: 'r' },
      { text: 'r3', answer: 'correct-usage', rationale: 'r' },
    ],
  };
  const noRationale = structuredClone(base);
  noRationale.rows[0].rationale = '';
  assert.match(validateQuestion(validQuestion(noRationale), catalog, 'f.yaml').join(' '), /rationale/);
});

test('rejects boolean-hazard ids in options_table columns', () => {
  const q = validQuestion({
    type: 'options_table', options: undefined,
    columns: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    rows: [
      { text: 'r1', answer: 'yes', rationale: 'r' },
      { text: 'r2', answer: 'no', rationale: 'r' },
      { text: 'r3', answer: 'yes', rationale: 'r' },
    ],
  });
  assert.match(validateQuestion(q, catalog, 'f.yaml').join(' '), /reserved/i);
});

test('rejects boolean-hazard ids in drag_drop categories, case-insensitively', () => {
  const q = validQuestion({
    type: 'drag_drop', options: undefined,
    categories: [{ id: 'YES', label: 'Yes' }, { id: 'Off', label: 'Off' }],
    items: [
      { text: 'i1', category: 'YES', rationale: 'r' },
      { text: 'i2', category: 'YES', rationale: 'r' },
      { text: 'i3', category: 'Off', rationale: 'r' },
      { text: 'i4', category: 'Off', rationale: 'r' },
    ],
  });
  assert.match(validateQuestion(q, catalog, 'f.yaml').join(' '), /reserved/i);
});

test('rejects an unknown item type', () => {
  const errs = validateQuestion(validQuestion({ type: 'essay' }), catalog, 'f.yaml');
  assert.ok(errs.length > 0);
  assert.match(errs.join(' '), /type/);
});

test('requires non-empty stem and reference', () => {
  assert.ok(validateQuestion(validQuestion({ stem: '  ' }), catalog, 'f.yaml').length > 0);
  assert.ok(validateQuestion(validQuestion({ reference: '' }), catalog, 'f.yaml').length > 0);
});

test('error messages are prefixed with source and question id', () => {
  const errs = validateQuestion(validQuestion({ domain: 'bogus' }), catalog, 'myfile.yaml');
  assert.match(errs[0], /^myfile\.yaml:test-001:/);
});

test('accumulates every violation rather than stopping at the first', () => {
  const errs = validateQuestion(validQuestion({
    domain: 'bogus', knowledge: ['nope'], difficulty: 9, stem: '', reference: '',
  }), catalog, 'f.yaml');
  assert.ok(errs.length >= 5, `expected >=5 errors, got ${errs.length}: ${errs.join(' | ')}`);
});

test('validateBank reports duplicate ids and returns ALL errors at once', () => {
  const errs = validateBank(
    [validQuestion(), validQuestion(), validQuestion({ id: 'test-002', domain: 'bogus' })],
    catalog
  );
  assert.match(errs.join(' '), /duplicate/i);
  assert.ok(errs.length >= 2, 'must not stop at the first error');
});

test('validateBank accepts a clean bank', () => {
  assert.deepStrictEqual(
    validateBank([validQuestion(), validQuestion({ id: 'test-002' })], catalog), []);
});

test('validateBank uses each question\'s _source in messages', () => {
  const q = validQuestion({ domain: 'bogus' });
  q._source = 'english/punctuation.yaml';
  assert.match(validateBank([q], catalog).join(' '), /english\/punctuation\.yaml:test-001:/);
});
