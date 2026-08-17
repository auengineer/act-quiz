// Grading engine: scores a submitted response against a question, and builds
// the canonical correct response for a question.
//
// All grading is all-or-nothing. No partial credit, for any item type, ever
// — this mirrors the real ACT, which scores every item dichotomously and
// applies no penalty for a wrong answer over a blank one.
//
// `grade` never throws on a malformed *response* — bad input from a client
// is a wrong answer, not a server error, so anything that doesn't match the
// expected shape simply grades false. It DOES throw on an unrecognized
// `question.type`: an unknown type means the bank contains something the app
// cannot render or score, which is a programming error, not user input.
//
// This module does no I/O and has no dependency on the catalog or loader —
// it is a pure function of (question, response) -> boolean.

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isInteger(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

function inRange(i, length) {
  return isInteger(i) && i >= 0 && i < length;
}

function gradeMultipleChoice(q, response) {
  if (!isPlainObject(response)) return false;
  const { choice } = response;
  const options = Array.isArray(q.options) ? q.options : [];
  if (!inRange(choice, options.length)) return false;
  return options[choice]?.correct === true;
}

function gradeMultipleResponse(q, response) {
  if (!isPlainObject(response)) return false;
  const { choices } = response;
  if (!Array.isArray(choices)) return false;
  const options = Array.isArray(q.options) ? q.options : [];
  for (const c of choices) {
    if (!inRange(c, options.length)) return false;
  }
  // De-duplicate before comparing lengths, so [0,0] doesn't look like a
  // 2-element set.
  const submitted = new Set(choices);
  const correctSet = new Set();
  options.forEach((opt, i) => {
    if (opt && opt.correct === true) correctSet.add(i);
  });
  if (submitted.size !== correctSet.size) return false;
  for (const c of submitted) {
    if (!correctSet.has(c)) return false;
  }
  return true;
}

function gradeBuildList(q, response) {
  if (!isPlainObject(response)) return false;
  const { order } = response;
  if (!Array.isArray(order)) return false;
  const steps = Array.isArray(q.steps) ? q.steps : [];
  if (order.length !== steps.length) return false;
  for (let i = 0; i < order.length; i++) {
    if (order[i] !== i) return false;
  }
  return true;
}

function gradeDragDrop(q, response) {
  if (!isPlainObject(response)) return false;
  const { placements } = response;
  if (!isPlainObject(placements)) return false; // rejects arrays and null

  const items = Array.isArray(q.items) ? q.items : [];
  const categories = Array.isArray(q.categories) ? q.categories : [];
  const validCategoryIds = new Set(categories.map((c) => c && c.id));

  const keys = Object.keys(placements);
  if (keys.length !== items.length) return false; // no extra keys, none missing

  for (let i = 0; i < items.length; i++) {
    const placed = placements[String(i)];
    if (!Object.prototype.hasOwnProperty.call(placements, String(i))) return false;
    if (!validCategoryIds.has(placed)) return false;
    if (placed !== items[i].category) return false;
  }
  return true;
}

function gradeOptionsTable(q, response) {
  if (!isPlainObject(response)) return false;
  const { answers } = response;
  if (!isPlainObject(answers)) return false; // rejects arrays and null

  const rows = Array.isArray(q.rows) ? q.rows : [];
  const columns = Array.isArray(q.columns) ? q.columns : [];
  const validColumnIds = new Set(columns.map((c) => c && c.id));

  const keys = Object.keys(answers);
  if (keys.length !== rows.length) return false; // no extra keys, none missing

  for (let i = 0; i < rows.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(answers, String(i))) return false;
    const given = answers[String(i)];
    if (!validColumnIds.has(given)) return false;
    if (given !== rows[i].answer) return false;
  }
  return true;
}

const GRADERS = {
  multiple_choice: gradeMultipleChoice,
  multiple_response: gradeMultipleResponse,
  build_list: gradeBuildList,
  drag_drop: gradeDragDrop,
  options_table: gradeOptionsTable,
};

export function grade(question, response) {
  const grader = GRADERS[question?.type];
  if (!grader) {
    throw new Error(`grade: unrecognized item type "${question?.type}".`);
  }
  return grader(question, response);
}

const BUILDERS = {
  multiple_choice(q) {
    const index = q.options.findIndex((opt) => opt && opt.correct === true);
    return { choice: index };
  },
  multiple_response(q) {
    const choices = [];
    q.options.forEach((opt, i) => {
      if (opt && opt.correct === true) choices.push(i);
    });
    return { choices };
  },
  build_list(q) {
    return { order: q.steps.map((_, i) => i) };
  },
  drag_drop(q) {
    const placements = {};
    q.items.forEach((item, i) => {
      placements[i] = item.category;
    });
    return { placements };
  },
  options_table(q) {
    const answers = {};
    q.rows.forEach((row, i) => {
      answers[i] = row.answer;
    });
    return { answers };
  },
};

export function correctResponse(question) {
  const builder = BUILDERS[question?.type];
  if (!builder) {
    throw new Error(`correctResponse: unrecognized item type "${question?.type}".`);
  }
  return builder(question);
}
