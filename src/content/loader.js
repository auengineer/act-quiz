// Loads the question bank off disk: recursively walks a directory for
// question YAML files, parses and flattens them, stamps each question with
// its source path, validates the whole bank against the blueprint catalog,
// and returns a deterministically ordered array.
//
// Both `dir` and `catalog` are required and explicit on every call — there is
// no default directory, so a call site can never silently load the wrong
// bank (e.g. the real content when a test meant to point at a fixture).

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseYaml } from './yaml.js';
import { validateBank } from './validate.js';

// Path relative to `dir`, with forward slashes on every platform (including
// Windows, where `relative` returns backslashes).
function toSourcePath(dir, fullPath) {
  return relative(dir, fullPath).split(sep).join('/');
}

// Recursively collects every `.yaml` file under `dir`, sorted for
// deterministic traversal. Uses the manual recursion form (rather than
// `readdirSync(dir, { recursive: true })`) so behavior does not depend on a
// specific Node version's recursive-readdir semantics.
function findYamlFiles(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findYamlFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.yaml')) {
      files.push(full);
    }
  }
  return files;
}

export function loadBank(dir, catalog) {
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new Error('loadBank requires a directory path.');
  }
  if (!catalog) {
    throw new Error('loadBank requires a catalog.');
  }

  const stat = statSync(dir); // throws ENOENT if dir does not exist
  if (!stat.isDirectory()) {
    throw new Error(`loadBank: not a directory: ${dir}`);
  }

  const files = findYamlFiles(dir).sort();
  const questions = [];

  for (const file of files) {
    const source = toSourcePath(dir, file);
    const text = readFileSync(file, 'utf8');
    let parsed;
    try {
      parsed = parseYaml(text);
    } catch (e) {
      throw new Error(`Failed to parse ${source}: ${e.message}`);
    }

    if (!parsed || !Object.prototype.hasOwnProperty.call(parsed, 'questions')) {
      throw new Error(`${source}: no top-level "questions:" key.`);
    }
    // An empty `questions:` key (nothing under it) parses to `null` — that is
    // a legitimately empty file, distinct from the key being absent
    // entirely, so it is let through as an empty list rather than rejected.
    const rawQuestions = parsed.questions;
    let fileQuestions;
    if (rawQuestions === null) {
      fileQuestions = [];
    } else if (!Array.isArray(rawQuestions)) {
      throw new Error(`${source}: "questions" must be a sequence, got ${typeof rawQuestions}.`);
    } else {
      fileQuestions = rawQuestions;
    }

    for (const q of fileQuestions) {
      if (q && typeof q === 'object') {
        q._source = source;
      }
      questions.push(q);
    }
  }

  const errors = validateBank(questions, catalog);
  if (errors.length > 0) {
    throw new Error(
      `Question bank failed validation (${errors.length} error(s)):\n${errors.join('\n')}`
    );
  }

  questions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return questions;
}
