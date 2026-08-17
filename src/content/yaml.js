// Zero-dependency parser for the YAML subset used by this app's content files.
//
// Supported: nested maps, block sequences (of maps or scalars), flow sequences
// of scalars, quoted scalars, bare scalars, integers, bare true/false booleans,
// `|` literal and `>` folded block scalars, comments, and blank lines.
//
// Deliberately NOT YAML 1.1 compliant: bare yes/no/on/off stay strings. This is
// load-bearing — question schema ids can collide with those words, and boolean
// coercion would silently corrupt answer keys. Do not "fix" this.
//
// Unsupported constructs (anchors/aliases, merge keys, document markers, complex
// keys, tab indentation) throw SyntaxError naming the 1-based line number.
//
// Design note: comment-stripping and blank-line skipping only apply at
// "structural" positions (map keys, sequence entries) — never inside `|`/`>`
// block scalar bodies, which are raw literal text and may legitimately contain
// `#` or blank lines (folded blank lines are paragraph breaks).

class Line {
  constructor(raw, number) {
    this.raw = raw;
    this.number = number;
    const indentMatch = raw.match(/^[ ]*/)[0];
    this.indent = indentMatch.length;
    this.rawContent = raw.slice(this.indent); // indent stripped; comments NOT stripped
    this.isBlank = this.rawContent.trim() === '';
  }
}

function fail(message, lineNumber) {
  throw new SyntaxError(`${message} at line ${lineNumber}`);
}

// Strip a trailing comment, respecting quote state. `#` only starts a comment
// when it is not inside a single- or double-quoted string.
function stripComment(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === '\\') i++; // skip escaped char
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '#') return text.slice(0, i);
  }
  return text;
}

// Replace the interior of single-/double-quoted spans with a neutral filler
// character, preserving the quote delimiters and everything outside quotes.
// Used so forbidden-token detection (&, *, ---, ?, <<) never fires on
// characters that only appear inside a quoted scalar value.
function maskQuoted(text) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") { inSingle = false; out += ch; } else { out += 'x'; }
      continue;
    }
    if (inDouble) {
      if (ch === '"') { inDouble = false; out += ch; }
      else if (ch === '\\') { out += 'xx'; i++; }
      else { out += 'x'; }
      continue;
    }
    if (ch === "'") { inSingle = true; out += ch; continue; }
    if (ch === '"') { inDouble = true; out += ch; continue; }
    out += ch;
  }
  return out;
}

// True when `text`, once quoted spans are masked out, begins with `{` — a
// flow map opener. Flow maps are outside the supported subset; the caller is
// expected to throw rather than let `{ id: a, name: b }` get silently
// misparsed as a bare-scalar key/value split on the first colon.
function isFlowMapOpener(text) {
  return maskQuoted(text).trim().startsWith('{');
}

function checkForbidden(text, lineNumber) {
  const masked = maskQuoted(text);
  const trimmed = masked.trim();
  if (trimmed === '---' || trimmed.startsWith('--- ')) {
    fail('Document markers are not supported', lineNumber);
  }
  if (trimmed.startsWith('?')) {
    fail('Complex keys are not supported', lineNumber);
  }
  if (trimmed.startsWith('<<')) {
    fail('Merge keys are not supported', lineNumber);
  }
  if (/(^|\s)&\S/.test(trimmed)) {
    fail('Anchors are not supported', lineNumber);
  }
  if (/(^|\s)\*\S/.test(trimmed)) {
    fail('Aliases are not supported', lineNumber);
  }
}

function parseScalar(raw) {
  const text = raw.trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"') {
    return unescapeDouble(text.slice(1, -1));
  }
  if (text.length >= 2 && text[0] === "'" && text[text.length - 1] === "'") {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (inner === '') return [];
    return inner.split(',').map((item) => parseScalar(item.trim()));
  }
  return text;
}

function unescapeDouble(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === 'n') { out += '\n'; i++; continue; }
      if (next === 't') { out += '\t'; i++; continue; }
      if (next === '"') { out += '"'; i++; continue; }
      if (next === '\\') { out += '\\'; i++; continue; }
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripKeyQuotes(key) {
  if (key.length >= 2 && key[0] === '"' && key[key.length - 1] === '"') {
    return unescapeDouble(key.slice(1, -1));
  }
  if (key.length >= 2 && key[0] === "'" && key[key.length - 1] === "'") {
    return key.slice(1, -1).replace(/''/g, "'");
  }
  return key;
}

// Split "key: rest" into { key, rest }, or return null if no top-level colon
// is found (colon inside a quoted span doesn't count).
function tryKeyValue(content) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === ':' && (i + 1 === content.length || content[i + 1] === ' ')) {
      return { key: content.slice(0, i).trim(), rest: content.slice(i + 1).trim() };
    }
  }
  return null;
}

function splitKeyValue(content, lineNumber) {
  const kv = tryKeyValue(content);
  if (kv === null) fail('Expected "key: value"', lineNumber);
  return kv;
}

export function parseYaml(text) {
  // Normalize CRLF (the Windows default, and this project has no git to
  // normalize line endings on checkout) so block-scalar bodies never end up
  // with embedded \r. Ordinary key: value lines happen to survive CRLF
  // because structuralContent() trims each line, but block scalar bodies are
  // sliced raw and would otherwise silently retain \r before every \n.
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const lines = [];

  for (let i = 0; i < rawLines.length; i++) {
    const lineNumber = i + 1;
    const raw = rawLines[i];
    const leading = raw.match(/^[\t ]*/)[0];
    if (leading.includes('\t')) {
      fail('Tab characters are not allowed for indentation', lineNumber);
    }
    lines.push(new Line(raw, lineNumber));
  }

  let pos = 0;

  function peek() {
    return pos < lines.length ? lines[pos] : null;
  }

  // A line is "skippable" at structural positions if, once its comment is
  // stripped, nothing but whitespace remains.
  function isSkippable(line) {
    return stripComment(line.rawContent).trim() === '';
  }

  function skipNonStructural() {
    while (pos < lines.length && isSkippable(lines[pos])) pos++;
  }

  // Returns the next structural line's comment-stripped, trimmed content,
  // without advancing `pos`. Also runs forbidden-token checks.
  function structuralContent(line) {
    const stripped = stripComment(line.rawContent).trim();
    checkForbidden(stripped, line.number);
    return stripped;
  }

  // Consume a block scalar (`|` or `>`) body. `minIndent` is the indent of
  // the key line that owns the block; body lines must be indented deeper.
  // Blank lines are part of the raw body (no comment stripping applies).
  function readBlockScalar(mode, minIndent) {
    const bodyLines = [];
    let baseIndent = null;
    let trailingBlanks = 0;
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.isBlank) {
        bodyLines.push('');
        trailingBlanks++;
        pos++;
        continue;
      }
      if (line.indent <= minIndent) break;
      if (baseIndent === null) baseIndent = line.indent;
      bodyLines.push(line.raw.slice(baseIndent));
      pos++;
      trailingBlanks = 0;
    }
    if (trailingBlanks > 0) bodyLines.length -= trailingBlanks; // chomp trailing blanks

    if (mode === '|') {
      return bodyLines.length ? bodyLines.join('\n') + '\n' : '\n';
    }
    // Folded: join lines with spaces; a blank line becomes a paragraph break.
    let out = '';
    let prevBlank = false;
    let first = true;
    for (const bl of bodyLines) {
      if (bl === '') {
        out += '\n';
        prevBlank = true;
        continue;
      }
      if (first) {
        out += bl;
      } else if (prevBlank) {
        out += bl;
      } else {
        out += ' ' + bl;
      }
      first = false;
      prevBlank = false;
    }
    return out + '\n';
  }

  // Parse a block (map or sequence) whose entries have indent >= `indent`.
  function parseBlock(indent) {
    skipNonStructural();
    const line = peek();
    if (line && line.indent >= indent && /^-(\s|$)/.test(line.rawContent)) {
      return parseSequence(line.indent);
    }
    return parseMap(indent);
  }

  function parseSequence(indent) {
    const arr = [];
    while (true) {
      skipNonStructural();
      const line = peek();
      if (!line || line.indent !== indent) break;
      const content = structuralContent(line);
      if (!/^-(\s|$)/.test(content)) break;
      pos++;

      const afterDash = content.slice(1);
      const rest = afterDash.trim();
      // Sibling keys of a `- key: value` map entry live at the column right
      // after the dash and its following spaces.
      const siblingIndent = line.indent + 1 + (afterDash.length - afterDash.trimStart().length);

      if (rest === '') {
        skipNonStructural();
        const next = peek();
        if (!next || next.indent <= indent) {
          arr.push(null);
          continue;
        }
        arr.push(parseBlock(next.indent));
        continue;
      }

      if (/^-(\s|$)/.test(rest)) {
        fail('Nested sequence dashes on one line are not supported', line.number);
      }

      if (isFlowMapOpener(rest)) {
        fail('Flow maps are not supported', line.number);
      }

      const kv = tryKeyValue(rest);
      if (kv === null) {
        arr.push(parseScalar(rest));
        continue;
      }

      const obj = {};
      assignKeyValue(obj, kv.key, kv.rest, line, siblingIndent);
      while (true) {
        skipNonStructural();
        const next = peek();
        if (!next || next.indent !== siblingIndent) break;
        const nextContent = structuralContent(next);
        if (/^-(\s|$)/.test(nextContent)) break;
        pos++;
        const nkv = splitKeyValue(nextContent, next.number);
        assignKeyValue(obj, nkv.key, nkv.rest, next, siblingIndent);
      }
      arr.push(obj);
    }
    return arr;
  }

  function assignKeyValue(obj, key, rest, line, containerIndent) {
    const cleanKey = stripKeyQuotes(key);
    if (rest === '') {
      skipNonStructural();
      const next = peek();
      if (next && next.indent > line.indent) {
        obj[cleanKey] = parseBlock(next.indent);
      } else {
        obj[cleanKey] = null;
      }
      return;
    }
    if (rest === '|' || rest === '>') {
      obj[cleanKey] = readBlockScalar(rest, line.indent);
      return;
    }
    if (isFlowMapOpener(rest)) {
      fail('Flow maps are not supported', line.number);
    }
    obj[cleanKey] = parseScalar(rest);
  }

  function parseMap(indent) {
    const obj = {};
    while (true) {
      skipNonStructural();
      const line = peek();
      if (!line || line.indent !== indent) break;
      const content = structuralContent(line);
      if (/^-(\s|$)/.test(content)) break;
      pos++;
      const { key, rest } = splitKeyValue(content, line.number);
      assignKeyValue(obj, key, rest, line, indent);
    }
    return obj;
  }

  skipNonStructural();
  if (pos >= lines.length) return {};

  const topIndent = lines[pos].indent;
  const result = parseBlock(topIndent);

  skipNonStructural();
  if (pos < lines.length) {
    fail('Unexpected indentation', lines[pos].number);
  }

  return result;
}
