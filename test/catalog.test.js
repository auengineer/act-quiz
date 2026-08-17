import { test } from 'node:test';
import assert from 'node:assert';
import { loadCatalog, jobTaskDomain, knowledgeAreas } from '../src/content/catalog.js';

const catalog = loadCatalog();

test('loads exactly the three scored ACT multiple-choice sections', () => {
  assert.deepStrictEqual([...catalog.domains.keys()].sort(), ['english', 'math', 'reading']);
});

test('carries weights proportional to the real section lengths', () => {
  // English 50, Math 45, Reading 36 of 131 scored items -> 38.2 / 34.4 / 27.5.
  const mid = (id) => {
    const d = catalog.domains.get(id);
    return (d.minPct + d.maxPct) / 2;
  };
  assert.strictEqual(mid('english'), 38);
  assert.strictEqual(mid('math'), 34);
  assert.strictEqual(mid('reading'), 28);
});

test('section midpoints sum to approximately 100', () => {
  let sum = 0;
  for (const d of catalog.domains.values()) sum += (d.minPct + d.maxPct) / 2;
  assert.ok(Math.abs(sum - 100) <= 1, `midpoints summed to ${sum}`);
});

test('every section range is well formed', () => {
  for (const d of catalog.domains.values()) {
    assert.ok(d.minPct < d.maxPct, `${d.id} range inverted`);
    assert.ok(d.jobTasks.length > 0, `${d.id} has no reporting categories`);
  }
});

test('sections are ordered the way the test is administered', () => {
  // Load-bearing: sampleBlueprint walks catalog.domains in insertion order and
  // does not re-sort, so this ordering is what makes a mock exam arrive
  // English -> Math -> Reading rather than interleaved.
  assert.deepStrictEqual([...catalog.domains.keys()], ['english', 'math', 'reading']);
});

test('reporting-category counts match ACT\'s published categories', () => {
  const counts = {};
  for (const d of catalog.domains.values()) counts[d.id] = d.jobTasks.length;
  assert.deepStrictEqual(counts, { english: 3, math: 3, reading: 3 });
});

test('reporting-category ids are globally unique', () => {
  const seen = new Set();
  for (const d of catalog.domains.values())
    for (const t of d.jobTasks) {
      assert.ok(!seen.has(t.id), `duplicate reporting-category id ${t.id}`);
      seen.add(t.id);
    }
});

test('reporting-category names are non-empty full sentences', () => {
  for (const d of catalog.domains.values())
    for (const t of d.jobTasks) {
      assert.ok(t.name.length > 20, `${t.id} name looks truncated: "${t.name}"`);
      assert.ok(t.name.endsWith('.'), `${t.id} name should be a full sentence`);
    }
});

test('jobTaskDomain resolves a category to its owning section', () => {
  assert.strictEqual(jobTaskDomain(catalog, 'conventions-of-standard-english'), 'english');
  assert.strictEqual(jobTaskDomain(catalog, 'preparing-for-higher-math'), 'math');
  assert.strictEqual(jobTaskDomain(catalog, 'craft-and-structure'), 'reading');
  assert.strictEqual(jobTaskDomain(catalog, 'no-such-task'), null);
});

test('knowledge areas load with subtopics', () => {
  const areas = knowledgeAreas(catalog);
  assert.ok(areas.length >= 10, `only ${areas.length} areas`);
  for (const a of areas) assert.ok(a.subtopics.length >= 3, `${a.id} needs >=3 subtopics`);
});

// The flat map is the whole point of the knowledge axis being taggable at two
// levels: validate.js checks membership with a single `catalog.knowledge.get`,
// so a subtopic missing from this map would make every question tagged with it
// fail validation with a confusing "does not resolve" error.
test('the knowledge map is flat -- both areas and subtopics are lookup keys', () => {
  const area = catalog.knowledge.get('geometry');
  assert.strictEqual(area.parent, null);
  assert.ok(area.subtopics.length > 0);

  const subtopic = catalog.knowledge.get('circles');
  assert.ok(subtopic, 'subtopic ids must be directly resolvable');
  assert.strictEqual(subtopic.parent, 'geometry');
  assert.deepStrictEqual(subtopic.subtopics, []);
});

test('knowledgeAreas returns only top-level areas, in catalog order', () => {
  const areas = knowledgeAreas(catalog);
  for (const a of areas) assert.strictEqual(a.parent, null, `${a.id} is not top-level`);
  assert.strictEqual(areas[0].id, 'grammar-and-usage');
});

test('area and subtopic ids share one namespace with no collisions', () => {
  // buildKnowledge throws on a collision, so a clean load already proves this;
  // the assertion re-states it as an invariant rather than a side effect.
  const ids = [...catalog.knowledge.keys()];
  assert.strictEqual(new Set(ids).size, ids.length);
});
