import { test } from 'node:test';
import assert from 'node:assert';
import { loadCatalog } from '../src/content/catalog.js';
import { loadBank } from '../src/content/loader.js';

const catalog = loadCatalog();
const bank = loadBank('content/questions', catalog);

test('the bank meets its target size and blueprint distribution', () => {
  assert.ok(bank.length >= 380, `expected >=380 questions, got ${bank.length}`);

  const byDomain = {};
  for (const q of bank) byDomain[q.domain] = (byDomain[q.domain] ?? 0) + 1;
  for (const d of catalog.domains.values()) {
    const pct = ((byDomain[d.id] ?? 0) / bank.length) * 100;
    assert.ok(pct >= d.minPct - 4 && pct <= d.maxPct + 4,
      `${d.id}: ${pct.toFixed(1)}% outside ${d.minPct}-${d.maxPct}% (+/-4)`);
  }

  // A full mock draws 50/45/36 of multiple_choice ONLY, so each section needs
  // that many real ACT-format items before the exam mode can even be honest
  // about its own composition. This assertion is what stops a bank that looks
  // big enough overall from quietly under-filling one section of a mock.
  const mcByDomain = {};
  for (const q of bank) if (q.type === 'multiple_choice') mcByDomain[q.domain] = (mcByDomain[q.domain] ?? 0) + 1;
  for (const [id, need] of Object.entries({ english: 50, math: 45, reading: 36 }))
    assert.ok((mcByDomain[id] ?? 0) >= need,
      `${id}: only ${mcByDomain[id] ?? 0} multiple_choice items, a mock needs ${need}`);

  const byType = {};
  for (const q of bank) byType[q.type] = (byType[q.type] ?? 0) + 1;
  for (const t of ['multiple_choice','multiple_response','build_list','drag_drop','options_table'])
    assert.ok((byType[t] ?? 0) >= 8, `only ${byType[t] ?? 0} ${t} questions`);
});

test('every difficulty tier is well represented in every section', () => {
  // The blueprint sampler's difficulty balancing can only work with what the
  // bank gives it -- a section with no hard items silently produces an easy
  // mock, with nothing in the sampler to indicate why.
  const seen = new Map();
  for (const q of bank) seen.set(`${q.domain}:${q.difficulty}`, (seen.get(`${q.domain}:${q.difficulty}`) ?? 0) + 1);
  for (const d of catalog.domains.values())
    for (const tier of [1, 2, 3])
      assert.ok((seen.get(`${d.id}:${tier}`) ?? 0) >= 10,
        `${d.id} has only ${seen.get(`${d.id}:${tier}`) ?? 0} difficulty-${tier} questions`);
});

test('every reporting category has at least one question', () => {
  const covered = new Set(bank.map(q => q.job_task));
  const missing = [];
  for (const d of catalog.domains.values())
    for (const t of d.jobTasks) if (!covered.has(t.id)) missing.push(t.id);
  assert.deepStrictEqual(missing, [], `reporting categories with no questions: ${missing.join(', ')}`);
});

test('every knowledge area and subtopic has at least one question', () => {
  const covered = new Set(bank.flatMap(q => q.knowledge));
  const missing = [...catalog.knowledge.keys()].filter(id => !covered.has(id));
  assert.deepStrictEqual(missing, [], `knowledge tags with no questions: ${missing.join(', ')}`);
});

test('correct-answer position is not patterned', () => {
  // Math items have five options and English/Reading items have four, so the
  // two are counted separately -- pooling them would make position 4 look
  // artificially rare purely because most items have no position 4.
  for (const [label, width] of [['4-option', 4], ['5-option', 5]]) {
    const mc = bank.filter(q => q.type === 'multiple_choice' && q.options.length === width);
    assert.ok(mc.length > 0, `no ${label} multiple-choice questions found`);
    const counts = new Array(width).fill(0);
    for (const q of mc) counts[q.options.findIndex(o => o.correct)]++;
    const max = Math.max(...counts), min = Math.min(...counts);
    const cap = width === 4 ? 0.35 : 0.30;
    assert.ok(max <= mc.length * cap,
      `${label} correct-answer positions are skewed: ${JSON.stringify(counts)}`);
    assert.ok(max - min <= mc.length * 0.25,
      `${label} correct-answer positions are skewed: ${JSON.stringify(counts)}`);
  }
});

test('every question carries a relative _source path', () => {
  for (const q of bank) {
    assert.ok(q._source, `${q.id} missing _source`);
    assert.ok(!q._source.includes('content/questions'),
      `${q.id} _source should be relative to dir, got ${q._source}`);
    assert.match(q._source, /\.yaml$/);
  }
});

test('question ids are unique across the bank', () => {
  const ids = bank.map(q => q.id);
  assert.strictEqual(new Set(ids).size, ids.length);
});

test('loadBank throws listing EVERY error when content is invalid', () => {
  let err;
  try { loadBank('test/fixtures/bad-bank', catalog); }
  catch (e) { err = e; }
  assert.ok(err, 'expected loadBank to throw');
  assert.match(err.message, /english-bad/);
  assert.ok(err.message.split('\n').length >= 2,
    `expected all errors, got: ${err.message}`);
});

test('loadBank throws on a missing directory', () => {
  assert.throws(() => loadBank('content/does-not-exist', catalog));
});

test('every question references a reporting category belonging to its section', () => {
  for (const q of bank) {
    const domain = catalog.domains.get(q.domain);
    assert.ok(domain, `${q.id} has unknown domain ${q.domain}`);
    assert.ok(domain.jobTasks.some(t => t.id === q.job_task),
      `${q.id}: job_task ${q.job_task} does not belong to ${q.domain}`);
  }
});

test('loadBank names the file when the top-level "questions:" key is missing', () => {
  let err;
  try { loadBank('test/fixtures/missing-questions-key', catalog); }
  catch (e) { err = e; }
  assert.ok(err, 'expected loadBank to throw');
  assert.match(err.message, /bad\.yaml/);
  assert.match(err.message, /questions/);
});

test('loadBank names the file when "questions" is not a sequence (map)', () => {
  let err;
  try { loadBank('test/fixtures/questions-not-array', catalog); }
  catch (e) { err = e; }
  assert.ok(err, 'expected loadBank to throw');
  assert.match(err.message, /bad\.yaml/);
  assert.match(err.message, /sequence/);
});

test('loadBank names the file when "questions" is a scalar', () => {
  let err;
  try { loadBank('test/fixtures/questions-scalar', catalog); }
  catch (e) { err = e; }
  assert.ok(err, 'expected loadBank to throw');
  assert.match(err.message, /bad\.yaml/);
  assert.match(err.message, /sequence/);
});

test('loadBank treats a present-but-empty "questions:" key as an empty list, not an error', () => {
  const empty = loadBank('test/fixtures/empty-questions', catalog);
  assert.deepStrictEqual(empty, []);
});
