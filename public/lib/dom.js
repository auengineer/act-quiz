// Tiny DOM-building helper plus a seeded shuffle used everywhere display
// order needs to be randomized deterministically. No framework, no build
// step: this is the entire "templating layer" for the app.
//
// el() never touches innerHTML. Text children go in via
// document.createTextNode (the DOM-node equivalent of textContent), so
// authored content (question stems, rationales, option text) can never be
// interpreted as markup.

export function el(tag, props, children) {
  const node = document.createElement(tag);

  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class' || key === 'className') {
        node.className = value;
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }

  if (children !== undefined) {
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child === null || child === undefined) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        node.appendChild(document.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
  }

  return node;
}

// ---------------------------------------------------------------------------
// Seeded shuffle: hash the seed string to an integer, then Fisher-Yates with
// a mulberry32 PRNG. Deterministic for a given (array length, seed) pair --
// a page refresh mid-question reshuffles to the exact same order.
// ---------------------------------------------------------------------------

function hashSeed(str) {
  let h = 2166136261 >>> 0; // FNV-1a offset basis
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0; // FNV-1a prime
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle(array, seedString) {
  const rng = mulberry32(hashSeed(seedString));
  const result = array.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// Shuffles an array while tagging each element with its original index, so
// callers can map a displayed/chosen item back to the authored position the
// grading engine expects. Returns [{ item, index }, ...] in shuffled order.
export function shuffleIndexed(array, seedString) {
  const paired = array.map((item, index) => ({ item, index }));
  return seededShuffle(paired, seedString);
}

function isIdentityOrder(pairs) {
  return pairs.every((p, i) => p.index === i);
}

// Same as shuffleIndexed, but guarantees the result is never the identity
// (authored) order when the array has 2+ elements. Plain seededShuffle is
// deterministic per seed, so an identity result for a given id is not "bad
// luck on one run" -- it is that question's PERMANENT display order for
// every user, forever. That's harmless for item types where position isn't
// the answer, but for build_list the authored order IS the answer, so an
// identity shuffle there silently hands it to the user pre-arranged. Use
// this instead of shuffleIndexed anywhere authored order alone is the key.
export function shuffleIndexedNonIdentity(array, seedString, maxAttempts = 10) {
  const paired = array.map((item, index) => ({ item, index }));
  if (paired.length < 2) return paired;

  let result = seededShuffle(paired, seedString);
  let attempt = 0;
  while (isIdentityOrder(result) && attempt < maxAttempts) {
    attempt += 1;
    result = seededShuffle(paired, `${seedString}#${attempt}`);
  }
  if (isIdentityOrder(result)) {
    // Bound hit (astronomically unlikely past a couple of attempts, but
    // never allowed to spin): force a non-identity order by swapping the
    // first two elements, which is guaranteed non-identity for length >= 2.
    result = result.slice();
    [result[0], result[1]] = [result[1], result[0]];
  }
  return result;
}
