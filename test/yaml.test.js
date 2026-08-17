import { test } from 'node:test';
import assert from 'node:assert';
import { parseYaml } from '../src/content/yaml.js';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('parses scalars, ints, and quoted strings', () => {
  assert.deepStrictEqual(
    parseYaml('id: airway-014\ndifficulty: 2\nreference: "Standards — Airway"'),
    { id: 'airway-014', difficulty: 2, reference: 'Standards — Airway' }
  );
});

test('parses a sequence of scalars', () => {
  assert.deepStrictEqual(
    parseYaml('knowledge: [airway_management, respiratory_emergencies]'),
    { knowledge: ['airway_management', 'respiratory_emergencies'] }
  );
});

test('parses a block sequence of maps', () => {
  const text = [
    'options:',
    '  - text: "Apply oxygen"',
    '    correct: false',
    '    rationale: "Not enough."',
    '  - text: "Ventilate"',
    '    correct: true',
    '    rationale: "Correct."',
  ].join('\n');
  assert.deepStrictEqual(parseYaml(text), {
    options: [
      { text: 'Apply oxygen', correct: false, rationale: 'Not enough.' },
      { text: 'Ventilate', correct: true, rationale: 'Correct.' },
    ],
  });
});

test('parses block strings preserving newlines', () => {
  const text = 'stem: |\n  Line one.\n  Line two.\nid: x';
  assert.deepStrictEqual(parseYaml(text), { stem: 'Line one.\nLine two.\n', id: 'x' });
});

test('parses folded block strings joining lines with spaces', () => {
  const text = 'rationale: >\n  Shallow respirations at 32\n  produce low minute volume.\nid: x';
  assert.deepStrictEqual(parseYaml(text),
    { rationale: 'Shallow respirations at 32 produce low minute volume.\n', id: 'x' });
});

test('folded block strings treat a blank line as a paragraph break', () => {
  const text = 'r: >\n  First para.\n\n  Second para.\n';
  assert.deepStrictEqual(parseYaml(text), { r: 'First para.\nSecond para.\n' });
});

test('parses nested maps', () => {
  const text = 'a:\n  b:\n    c: 1';
  assert.deepStrictEqual(parseYaml(text), { a: { b: { c: 1 } } });
});

test('parses a block sequence of scalars', () => {
  assert.deepStrictEqual(parseYaml('tags:\n  - one\n  - two'), { tags: ['one', 'two'] });
});

test('ignores comments and blank lines', () => {
  assert.deepStrictEqual(parseYaml('# note\n\nid: x  # trailing\n'), { id: 'x' });
});

test('does not treat # inside a quoted string as a comment', () => {
  assert.deepStrictEqual(parseYaml('t: "a # b"'), { t: 'a # b' });
});

test('throws with a line number on tab indentation', () => {
  assert.throws(() => parseYaml('a:\n\tb: 1'), /line 2/);
});

test('throws on unsupported anchors', () => {
  assert.throws(() => parseYaml('a: &anchor 1'), /line 1/);
});

test('does NOT coerce yes/no to boolean', () => {
  assert.deepStrictEqual(parseYaml('answer: yes'), { answer: 'yes' });
  assert.deepStrictEqual(parseYaml('a: no\nb: on\nc: off'),
    { a: 'no', b: 'on', c: 'off' });
});

test('does coerce bare true/false to boolean', () => {
  assert.deepStrictEqual(parseYaml('a: true\nb: false'), { a: true, b: false });
});

test('parses CRLF line endings in block scalars without embedding \\r (regression, reads from an actual file)', () => {
  const path = join(tmpdir(), `act-quiz-yaml-crlf-${process.pid}-${Date.now()}.yaml`);
  const content = [
    'stem: |',
    '  Line one.',
    '  Line two.',
    'rationale: >',
    '  First para.',
    '',
    '  Second para.',
    'id: x',
  ].join('\r\n') + '\r\n';
  writeFileSync(path, content, 'utf8');
  try {
    const text = readFileSync(path, 'utf8');
    const result = parseYaml(text);
    assert.deepStrictEqual(result, {
      stem: 'Line one.\nLine two.\n',
      rationale: 'First para.\nSecond para.\n',
      id: 'x',
    });
    assert.ok(!result.stem.includes('\r'), 'stem must not contain \\r');
    assert.ok(!result.rationale.includes('\r'), 'rationale must not contain \\r');
  } finally {
    rmSync(path, { force: true });
  }
});

test('parses quoted scalars containing unquoted-forbidden characters * and &', () => {
  assert.deepStrictEqual(
    parseYaml('note: "give epi *IM only*"'),
    { note: 'give epi *IM only*' }
  );
  assert.deepStrictEqual(
    parseYaml('rationale: "reassess ABCs &vitals"'),
    { rationale: 'reassess ABCs &vitals' }
  );
});

test('still throws on genuine (unquoted) anchor and alias syntax', () => {
  assert.throws(() => parseYaml('a: &anchor 1'), /line 1/);
  assert.throws(() => parseYaml('a: *alias'), /line 1/);
});

test('unescapes double-quoted scalars: \\n, \\t, \\", \\\\', () => {
  assert.deepStrictEqual(
    parseYaml('t: "line1\\nline2\\ttabbed \\"quoted\\" back\\\\slash"'),
    { t: 'line1\nline2\ttabbed "quoted" back\\slash' }
  );
});

test("unescapes single-quoted scalars: '' becomes '", () => {
  assert.deepStrictEqual(
    parseYaml("t: 'it''s a test'"),
    { t: "it's a test" }
  );
});

test('throws on a flow map value instead of silently misparsing', () => {
  assert.throws(
    () => parseYaml('key: { id: a, name: b }'),
    /line 1/
  );
});

test('throws on a flow map as a block-sequence entry', () => {
  assert.throws(
    () => parseYaml('subtopics:\n  - { id: abc, name: "Some Name" }'),
    /line 2/
  );
});

test('a literal { inside a quoted scalar does not throw', () => {
  assert.deepStrictEqual(
    parseYaml('name: "press the { button"'),
    { name: 'press the { button' }
  );
});

test('flow sequences still parse (flow-map guard is not over-broad)', () => {
  assert.deepStrictEqual(
    parseYaml('knowledge: [airway_management, respiratory_emergencies]'),
    { knowledge: ['airway_management', 'respiratory_emergencies'] }
  );
});
