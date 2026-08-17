import { test } from 'node:test';
import assert from 'node:assert';
import {
  blueprintTargets, sampleBlueprint, DIFFICULTY_MIX, MOCK_SECTION_COUNTS, MOCK_TOTAL,
} from '../src/blueprint.js';
import { loadCatalog } from '../src/content/catalog.js';
import { makeRng } from '../src/scheduler.js';

const catalog = loadCatalog();
const NOW = 1_700_000_000_000;
const emptyCtx = { states: new Map(), accuracies: new Map() };

// 60 questions per section, cycling evenly through all three difficulty tiers
// so the balancer always has somewhere to swap from and to.
function bigBank() {
  const out = [];
  for (const d of catalog.domains.values())
    for (let i = 0; i < 60; i++)
      out.push({ id: `${d.id}-${i}`, domain: d.id, job_task: d.jobTasks[0].id,
                 knowledge: ['algebra'], type: 'multiple_choice',
                 difficulty: (i % 3) + 1 });
  return out;
}

function countBy(picked, key) {
  const counts = new Map();
  for (const p of picked) counts.set(p[key], (counts.get(p[key]) ?? 0) + 1);
  return counts;
}

test('targets sum exactly to the requested count', () => {
  for (const n of [5, 10, 20, 30, 50, 70, 100, 131]) {
    let sum = 0;
    for (const c of blueprintTargets(catalog, n).values()) sum += c;
    assert.strictEqual(sum, n, `n=${n}`);
  }
});

test('every section lands inside its weight range', () => {
  for (const n of [20, 30, 50, 100]) {
    const targets = blueprintTargets(catalog, n);
    for (const d of catalog.domains.values()) {
      const pct = (targets.get(d.id) / n) * 100;
      const slack = (1 / n) * 100;
      assert.ok(pct >= d.minPct - slack && pct <= d.maxPct + slack,
        `${d.id} at n=${n}: ${pct.toFixed(1)}% outside ${d.minPct}-${d.maxPct}%`);
    }
  }
});

test('English always receives the largest share', () => {
  for (const n of [20, 50, 100]) {
    const targets = blueprintTargets(catalog, n);
    const max = Math.max(...targets.values());
    assert.strictEqual(targets.get('english'), max, `n=${n}`);
  }
});

test('every section gets at least one item once n >= 3', () => {
  for (const n of [3, 5, 10, 20]) {
    for (const [id, c] of blueprintTargets(catalog, n))
      assert.ok(c >= 1, `${id} got ${c} at n=${n}`);
  }
});

test('blueprintTargets is deterministic', () => {
  assert.deepStrictEqual([...blueprintTargets(catalog, 37)],
                         [...blueprintTargets(catalog, 37)]);
});

test('sampleBlueprint realizes the target distribution exactly', () => {
  const picked = sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(3) });
  assert.strictEqual(picked.length, 100);
  const counts = countBy(picked, 'domain');
  for (const [id, want] of blueprintTargets(catalog, 100))
    assert.strictEqual(counts.get(id), want, `${id} mismatch`);
});

test('sampleBlueprint never repeats a question', () => {
  const picked = sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(4) });
  assert.strictEqual(new Set(picked.map(p => p.id)).size, picked.length);
});

test('a thin section degrades gracefully and backfills to the requested count', () => {
  const thin = bigBank().filter(q => q.domain !== 'reading' || q.id.endsWith('-0'));
  const picked = sampleBlueprint(thin, emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(5) });
  assert.strictEqual(picked.length, 100, 'must backfill rather than return short');
  assert.strictEqual(new Set(picked.map(p => p.id)).size, 100);
});

test('throws when the bank cannot supply the requested count', () => {
  assert.throws(() => sampleBlueprint(bigBank().slice(0, 5), emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(6) }), /insufficient/i);
});

// ---------------------------------------------------------------------------
// Section ordering -- what makes a mock exam arrive section by section.
// ---------------------------------------------------------------------------

test('a sampled set is grouped by section, in catalog order', () => {
  const picked = sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: 60, now: NOW, rng: makeRng(7) });
  const order = [];
  for (const q of picked) {
    if (order[order.length - 1] !== q.domain) order.push(q.domain);
  }
  assert.deepStrictEqual(order, ['english', 'math', 'reading'],
    'each section must appear as one contiguous block, in administration order');
});

// ---------------------------------------------------------------------------
// Mock exam composition
// ---------------------------------------------------------------------------

test('sectionCounts overrides apportionment with the real ACT section lengths', () => {
  const picked = sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: MOCK_TOTAL, now: NOW, rng: makeRng(14), sectionCounts: MOCK_SECTION_COUNTS });
  assert.strictEqual(picked.length, MOCK_TOTAL);
  const counts = countBy(picked, 'domain');
  assert.strictEqual(counts.get('english'), 50);
  assert.strictEqual(counts.get('math'), 45);
  assert.strictEqual(counts.get('reading'), 36);
});

test('the mock section counts really do differ from plain apportionment', () => {
  // If these happened to coincide, the override test above would pass
  // vacuously and a broken override would go unnoticed.
  const apportioned = blueprintTargets(catalog, MOCK_TOTAL);
  const differs = [...Object.entries(MOCK_SECTION_COUNTS)]
    .some(([id, n]) => apportioned.get(id) !== n);
  assert.ok(differs, 'apportionment and the published section lengths must not be identical');
});

// ---------------------------------------------------------------------------
// Difficulty balancing -- the soft constraint
// ---------------------------------------------------------------------------

test('difficulty balancing moves the drawn set toward the target mix', () => {
  const picked = sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(8) });
  const counts = countBy(picked, 'difficulty');
  for (const [tier, share] of Object.entries(DIFFICULTY_MIX)) {
    const want = Math.floor(share * 100);
    assert.ok((counts.get(Number(tier)) ?? 0) >= want,
      `difficulty ${tier}: got ${counts.get(Number(tier)) ?? 0}, wanted at least ${want}`);
  }
});

test('difficulty balancing RAISES a set that starts short of a tier', () => {
  // Only 4 hard questions per section (12 of 180). A plain per-section draw
  // lands nowhere near the 25 hard items a 100-question set wants, so the
  // balancer has to actively seek every one of them out.
  const lowHard = [];
  for (const d of catalog.domains.values())
    for (let i = 0; i < 60; i++)
      lowHard.push({ id: `${d.id}-${i}`, domain: d.id, job_task: d.jobTasks[0].id,
                     knowledge: ['algebra'], type: 'multiple_choice',
                     difficulty: i < 4 ? 3 : (i % 2) + 1 });

  const picked = sampleBlueprint(lowHard, emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(21) });

  assert.strictEqual(picked.length, 100);
  const hard = picked.filter(q => q.difficulty === 3).length;
  // 3 sections x 4 hard each = 12 available -- every one must be pulled in.
  assert.strictEqual(hard, 12,
    'the sampler must swap hard questions in when the draw starts below target');
});

test('difficulty balancing never breaks the section distribution', () => {
  const picked = sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(9) });
  const counts = countBy(picked, 'domain');
  for (const [id, want] of blueprintTargets(catalog, 100))
    assert.strictEqual(counts.get(id), want, `${id} skewed by difficulty balancing`);
});

test('difficulty balancing never breaks OVERRIDDEN section counts either', () => {
  const picked = sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: MOCK_TOTAL, now: NOW, rng: makeRng(22), sectionCounts: MOCK_SECTION_COUNTS });
  const counts = countBy(picked, 'domain');
  assert.strictEqual(counts.get('english'), 50);
  assert.strictEqual(counts.get('math'), 45);
  assert.strictEqual(counts.get('reading'), 36);
});

test('a bank of one uniform difficulty still samples successfully', () => {
  const flat = bigBank().map(q => ({ ...q, difficulty: 2 }));
  const picked = sampleBlueprint(flat, emptyCtx, catalog,
    { count: 100, now: NOW, rng: makeRng(10) });
  assert.strictEqual(picked.length, 100);
  assert.strictEqual(new Set(picked.map(p => p.id)).size, 100);
});

test('the same seed produces the same sample twice', () => {
  const ids = () => sampleBlueprint(bigBank(), emptyCtx, catalog,
    { count: 50, now: NOW, rng: makeRng(12) }).map(q => q.id);
  assert.deepStrictEqual(ids(), ids());
});

test('sampleBlueprint works against the REAL bank at full mock length', async () => {
  const { loadBank } = await import('../src/content/loader.js');
  const bank = loadBank('content/questions', catalog).filter(q => q.type === 'multiple_choice');
  const picked = sampleBlueprint(bank, emptyCtx, catalog,
    { count: MOCK_TOTAL, now: NOW, rng: makeRng(13), sectionCounts: MOCK_SECTION_COUNTS });
  assert.strictEqual(picked.length, MOCK_TOTAL);
  assert.strictEqual(new Set(picked.map(p => p.id)).size, picked.length);
  const counts = countBy(picked, 'domain');
  assert.strictEqual(counts.get('english'), 50);
  assert.strictEqual(counts.get('math'), 45);
  assert.strictEqual(counts.get('reading'), 36);
});
