// Validates authored question content against the ACT blueprint catalog
// before it can reach the quiz engine. Bias hard toward rejecting anything
// that cannot be positively confirmed well-formed: every check degrades to
// "record an error" rather than throwing, because malformed input is
// precisely what this module exists to catch.

import { jobTaskDomain } from './catalog.js';

// `multiple_choice` is the only format the real ACT uses, and the only one
// blueprint/mock draws will serve (see src/blueprint.js). The other four are
// drill-only study formats — genuinely useful for practice, never presented
// as exam-shaped. src/sessions.js is where that separation is enforced; this
// module only cares that each type is internally well-formed.
const ITEM_TYPES = new Set([
  'multiple_choice', 'multiple_response', 'build_list', 'drag_drop', 'options_table',
]);
const RESERVED_IDS = new Set(['yes', 'no', 'on', 'off', 'true', 'false']);
const DIFFICULTIES = new Set([1, 2, 3]);

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Validates a single option/item/row-shaped object's rationale (and text,
// when relevant) against a field name for the error message. Pushes onto
// `errs` with the given `prefix` and returns nothing.
function checkRationale(entry, index, label, prefix, errs) {
  if (!isPlainObject(entry)) {
    errs.push(`${prefix}${label} ${index} is not a valid object.`);
    return;
  }
  if (!isNonEmptyString(entry.rationale)) {
    errs.push(`${prefix}${label} ${index} is missing a non-empty rationale.`);
  }
}

function validateMultipleChoiceLike(q, prefix, errs, minCount, maxCount, minCorrect, maxCorrect, label) {
  const options = q.options;
  if (!Array.isArray(options)) {
    errs.push(`${prefix}${label} requires an options array.`);
    return;
  }
  if (options.length < minCount || options.length > maxCount) {
    const range = minCount === maxCount ? `exactly ${minCount}` : `${minCount}-${maxCount}`;
    errs.push(`${prefix}${label} requires ${range} options, found ${options.length}.`);
  }
  let correctCount = 0;
  options.forEach((opt, i) => {
    if (!isPlainObject(opt)) {
      errs.push(`${prefix}option ${i} is not a valid object.`);
      return;
    }
    if (!isNonEmptyString(opt.text)) {
      errs.push(`${prefix}option ${i} is missing non-empty text.`);
    }
    if (!isNonEmptyString(opt.rationale)) {
      errs.push(`${prefix}option ${i} is missing a non-empty rationale.`);
    }
    if (opt.correct === true) {
      correctCount += 1;
    }
  });
  if (correctCount < minCorrect || correctCount > maxCorrect) {
    const range = minCorrect === maxCorrect ? `exactly ${minCorrect}` : `${minCorrect}-${maxCorrect}`;
    errs.push(`${prefix}${label} requires ${range} correct option(s), found ${correctCount}.`);
  }
}

function validateBuildList(q, prefix, errs) {
  const steps = q.steps;
  if (!Array.isArray(steps)) {
    errs.push(`${prefix}build_list requires a steps array.`);
  } else {
    if (steps.length < 3) {
      errs.push(`${prefix}build_list requires at least 3 steps, found ${steps.length}.`);
    }
    steps.forEach((step, i) => {
      if (!isPlainObject(step) || !isNonEmptyString(step.text)) {
        errs.push(`${prefix}step ${i} is missing non-empty text.`);
      }
    });
  }
  if (!isNonEmptyString(q.rationale)) {
    errs.push(`${prefix}build_list requires a question-level rationale.`);
  }
}

function validateDragDrop(q, prefix, errs) {
  const categories = q.categories;
  const items = q.items;

  const validCategoryIds = new Set();
  if (!Array.isArray(categories)) {
    errs.push(`${prefix}drag_drop requires a categories array.`);
  } else {
    if (categories.length < 2) {
      errs.push(`${prefix}drag_drop requires at least 2 categories, found ${categories.length}.`);
    }
    categories.forEach((cat, i) => {
      if (!isPlainObject(cat) || !isNonEmptyString(cat.id) || !isNonEmptyString(cat.label)) {
        errs.push(`${prefix}category ${i} must have a non-empty id and label.`);
        return;
      }
      if (RESERVED_IDS.has(String(cat.id).toLowerCase())) {
        errs.push(`${prefix}category ${i} uses a reserved id "${cat.id}".`);
      }
      validCategoryIds.add(cat.id);
    });
  }

  if (!Array.isArray(items)) {
    errs.push(`${prefix}drag_drop requires an items array.`);
  } else {
    if (items.length < 4) {
      errs.push(`${prefix}drag_drop requires at least 4 items, found ${items.length}.`);
    }
    const usedCategories = new Set();
    items.forEach((item, i) => {
      if (!isPlainObject(item)) {
        errs.push(`${prefix}item ${i} is not a valid object.`);
        return;
      }
      if (!isNonEmptyString(item.text)) {
        errs.push(`${prefix}item ${i} is missing non-empty text.`);
      }
      if (!isNonEmptyString(item.rationale)) {
        errs.push(`${prefix}item ${i} is missing a non-empty rationale.`);
      }
      if (!isNonEmptyString(item.category) || !validCategoryIds.has(item.category)) {
        errs.push(`${prefix}item ${i} has a category "${item.category}" that does not resolve to a declared category.`);
      } else {
        usedCategories.add(item.category);
      }
    });
    for (const id of validCategoryIds) {
      if (!usedCategories.has(id)) {
        errs.push(`${prefix}category "${id}" is declared but used by no item.`);
      }
    }
  }
}

function validateOptionsTable(q, prefix, errs) {
  const columns = q.columns;
  const rows = q.rows;

  const validColumnIds = new Set();
  if (!Array.isArray(columns)) {
    errs.push(`${prefix}options_table requires a columns array.`);
  } else {
    if (columns.length < 2) {
      errs.push(`${prefix}options_table requires at least 2 columns, found ${columns.length}.`);
    }
    columns.forEach((col, i) => {
      if (!isPlainObject(col) || !isNonEmptyString(col.id) || !isNonEmptyString(col.label)) {
        errs.push(`${prefix}column ${i} must have a non-empty id and label.`);
        return;
      }
      if (RESERVED_IDS.has(String(col.id).toLowerCase())) {
        errs.push(`${prefix}column ${i} uses a reserved id "${col.id}".`);
      }
      validColumnIds.add(col.id);
    });
  }

  if (!Array.isArray(rows)) {
    errs.push(`${prefix}options_table requires a rows array.`);
  } else {
    if (rows.length < 3) {
      errs.push(`${prefix}options_table requires at least 3 rows, found ${rows.length}.`);
    }
    rows.forEach((row, i) => {
      if (!isPlainObject(row)) {
        errs.push(`${prefix}row ${i} is not a valid object.`);
        return;
      }
      if (!isNonEmptyString(row.text)) {
        errs.push(`${prefix}row ${i} is missing non-empty text.`);
      }
      if (!isNonEmptyString(row.rationale)) {
        errs.push(`${prefix}row ${i} is missing a non-empty rationale.`);
      }
      if (!isNonEmptyString(row.answer) || !validColumnIds.has(row.answer)) {
        errs.push(`${prefix}row ${i} has an answer "${row.answer}" that does not resolve to a declared column.`);
      }
    });
  }
}

export function validateQuestion(q, catalog, source) {
  const errs = [];
  const src = isNonEmptyString(source) ? source : '<unknown>';
  const idForPrefix = q && isNonEmptyString(q.id) ? q.id : '<unknown-id>';
  const prefix = `${src}:${idForPrefix}:`;

  if (!isPlainObject(q)) {
    return [`${prefix}question is not a valid object.`];
  }

  // Rule 1: id
  if (!isNonEmptyString(q.id)) {
    errs.push(`${prefix}id is missing or empty.`);
  }

  // Rule 2: domain
  let domainEntry = null;
  if (!isNonEmptyString(q.domain)) {
    errs.push(`${prefix}domain is missing or empty.`);
  } else {
    domainEntry = catalog.domains.get(q.domain) ?? null;
    if (!domainEntry) {
      errs.push(`${prefix}domain "${q.domain}" does not resolve against the catalog.`);
    }
  }

  // Rule 3: job_task
  if (!isNonEmptyString(q.job_task)) {
    errs.push(`${prefix}job_task is missing or empty.`);
  } else {
    const jobTaskDomainId = jobTaskDomain(catalog, q.job_task);
    if (!jobTaskDomainId) {
      errs.push(`${prefix}job_task "${q.job_task}" does not resolve against the catalog.`);
    } else if (domainEntry && jobTaskDomainId !== domainEntry.id) {
      errs.push(`${prefix}job_task "${q.job_task}" does not belong to declared domain "${q.domain}".`);
    }
  }

  // Rule 4: knowledge
  //
  // Both levels of the knowledge axis are legal tags (see catalog.js), but at
  // least one tag must be a top-level AREA. Without that rule a question
  // tagged only with subtopics contributes to no area row at all, and the
  // dashboard's knowledge heatmap grows a permanently-empty parent above a
  // populated child — a display bug with no visible cause in the data.
  if (!Array.isArray(q.knowledge) || q.knowledge.length === 0) {
    errs.push(`${prefix}knowledge must be a non-empty array.`);
  } else {
    let hasArea = false;
    q.knowledge.forEach((k, i) => {
      const entry = isNonEmptyString(k) ? catalog.knowledge.get(k) : undefined;
      if (!entry) {
        errs.push(`${prefix}knowledge entry ${i} ("${k}") does not resolve against the catalog.`);
        return;
      }
      if (entry.parent === null) hasArea = true;
    });
    if (!hasArea) {
      errs.push(
        `${prefix}knowledge must include at least one top-level area id, not only subtopic ids.`
      );
    }
  }

  // Rule 5: difficulty
  if (!DIFFICULTIES.has(q.difficulty)) {
    errs.push(`${prefix}difficulty must be one of 1, 2, 3 (got "${q.difficulty}").`);
  }

  // Rule 6: stem
  if (!isNonEmptyString(q.stem)) {
    errs.push(`${prefix}stem is missing or empty.`);
  }

  // Rule 7: reference
  if (!isNonEmptyString(q.reference)) {
    errs.push(`${prefix}reference is missing or empty.`);
  }

  // Rule 8: type
  if (!ITEM_TYPES.has(q.type)) {
    errs.push(`${prefix}type "${q.type}" is not a recognized item type.`);
  } else {
    // Rule 9 + 10 + 11: type-specific shape
    switch (q.type) {
      case 'multiple_choice':
        // 4 OR 5 options, because the ACT itself is inconsistent here: the
        // English and Reading sections use four answer choices (A/B/C/D and
        // F/G/H/J on alternating items), while Mathematics uses five
        // (A/B/C/D/E and F/G/H/J/K). Pinning this to exactly 4 would make
        // every authentic Math item invalid.
        validateMultipleChoiceLike(q, prefix, errs, 4, 5, 1, 1, 'multiple_choice');
        break;
      case 'multiple_response':
        validateMultipleChoiceLike(q, prefix, errs, 5, 6, 2, 3, 'multiple_response');
        break;
      case 'build_list':
        validateBuildList(q, prefix, errs);
        break;
      case 'drag_drop':
        validateDragDrop(q, prefix, errs);
        break;
      case 'options_table':
        validateOptionsTable(q, prefix, errs);
        break;
    }
  }

  return errs;
}

export function validateBank(questions, catalog) {
  const errs = [];
  if (!Array.isArray(questions)) {
    return [`<unknown>:<unknown>: question bank is not a valid array.`];
  }

  const idCounts = new Map();

  for (const q of questions) {
    const source = (isPlainObject(q) && isNonEmptyString(q._source)) ? q._source : '<unknown>';
    errs.push(...validateQuestion(q, catalog, source));

    if (isPlainObject(q) && isNonEmptyString(q.id)) {
      idCounts.set(q.id, (idCounts.get(q.id) || 0) + 1);
    }
  }

  for (const [id, count] of idCounts) {
    if (count > 1) {
      // Report against every question sharing this id, using each one's own source.
      for (const q of questions) {
        if (isPlainObject(q) && q.id === id) {
          const source = isNonEmptyString(q._source) ? q._source : '<unknown>';
          errs.push(`${source}:${id}: duplicate id used by ${count} questions.`);
        }
      }
    }
  }

  return errs;
}
