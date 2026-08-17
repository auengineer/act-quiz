// Content-authoring aid: loads and validates the bank, then prints the
// coverage numbers the test suite actually asserts on.
//
// This exists because `npm test` answers "is the bank valid?" but not "what is
// it still missing?" -- and while writing several hundred questions, the
// second question is the one being asked constantly. Run it with:
//
//   node scripts/bank-report.js
//
// It reports, per section: question counts against the blueprint weights, the
// multiple-choice count against what a full mock needs, the difficulty spread,
// correct-answer position balance, and -- the slow one to find by hand -- every
// catalog tag that no question carries yet.

import { loadCatalog, knowledgeAreas } from '../src/content/catalog.js';
import { loadBank } from '../src/content/loader.js';
import { MOCK_SECTION_COUNTS } from '../src/blueprint.js';

const catalog = loadCatalog();
const bank = loadBank('content/questions', catalog);

const pct = (n, d) => (d === 0 ? 0 : (n / d) * 100).toFixed(1);
const tally = (items, key) => {
  const m = new Map();
  for (const i of items) m.set(key(i), (m.get(key(i)) ?? 0) + 1);
  return m;
};

console.log(`\nBank: ${bank.length} questions\n`);

// -- Per section -------------------------------------------------------------
console.log('Section          n     share   target    MC   mock needs   d1/d2/d3');
console.log('-'.repeat(74));
for (const d of catalog.domains.values()) {
  const inSection = bank.filter((q) => q.domain === d.id);
  const mc = inSection.filter((q) => q.type === 'multiple_choice').length;
  const diff = tally(inSection, (q) => q.difficulty);
  const need = MOCK_SECTION_COUNTS[d.id] ?? 0;
  const short = mc < need ? '  SHORT' : '';
  console.log(
    `${d.name.padEnd(15)} ${String(inSection.length).padStart(3)}  ` +
    `${pct(inSection.length, bank.length).padStart(6)}%  ${`${d.minPct}-${d.maxPct}%`.padStart(7)}  ` +
    `${String(mc).padStart(4)}  ${String(need).padStart(9)}${short}   ` +
    `${[1, 2, 3].map((t) => diff.get(t) ?? 0).join('/')}`
  );
}

// -- Item types --------------------------------------------------------------
console.log('\nItem types:');
for (const [type, n] of [...tally(bank, (q) => q.type)].sort()) {
  console.log(`  ${type.padEnd(20)} ${String(n).padStart(4)}${n < 8 ? '   (test wants >= 8)' : ''}`);
}

// -- Correct-answer position -------------------------------------------------
console.log('\nCorrect-answer position (multiple_choice):');
for (const width of [4, 5]) {
  const mc = bank.filter((q) => q.type === 'multiple_choice' && q.options.length === width);
  if (mc.length === 0) { console.log(`  ${width}-option: none`); continue; }
  const counts = new Array(width).fill(0);
  for (const q of mc) counts[q.options.findIndex((o) => o.correct)]++;
  const cap = width === 4 ? 0.35 : 0.30;
  const max = Math.max(...counts);
  const flag = max > mc.length * cap ? `   SKEWED (cap ${Math.floor(mc.length * cap)})` : '';
  console.log(`  ${width}-option (${mc.length}): [${counts.join(', ')}]${flag}`);
}

// -- Uncovered catalog tags --------------------------------------------------
const coveredJobTasks = new Set(bank.map((q) => q.job_task));
const missingJobTasks = [...catalog.domains.values()]
  .flatMap((d) => d.jobTasks.map((t) => t.id))
  .filter((id) => !coveredJobTasks.has(id));

const coveredKnowledge = new Set(bank.flatMap((q) => q.knowledge));
const missingKnowledge = [...catalog.knowledge.values()]
  .filter((k) => !coveredKnowledge.has(k.id));

console.log('\nUncovered reporting categories:',
  missingJobTasks.length ? `\n  ${missingJobTasks.join('\n  ')}` : ' none');

if (missingKnowledge.length === 0) {
  console.log('Uncovered knowledge tags: none');
} else {
  console.log(`Uncovered knowledge tags (${missingKnowledge.length}):`);
  for (const area of knowledgeAreas(catalog)) {
    const missing = missingKnowledge.filter((k) => k.id === area.id || k.parent === area.id);
    if (missing.length) console.log(`  ${area.id}: ${missing.map((k) => k.id).join(', ')}`);
  }
}
console.log('');
