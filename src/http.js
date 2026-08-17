// Small, dependency-free HTTP helpers shared by the router: a typed error
// for deliberate status codes, JSON request/response plumbing with a body
// size cap, and a static file server whose path-traversal defense is
// structural (resolve-then-prefix-check), not a filter on the input string.

import { readFile } from 'node:fs/promises';
import { resolve as resolvePath, extname, sep } from 'node:path';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

const PUBLIC_DIR = resolvePath('public');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// A deliberate, status-carrying error a handler can throw. Anything that is
// NOT an HttpError is treated by the router as an unexpected bug (500).
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

// Reads and JSON-parses a request body. Rejects with HttpError(413) once the
// body exceeds MAX_BODY_BYTES, and HttpError(400) on malformed JSON -- both
// are user errors, never a 500. An empty body parses to {}.
export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, 'Request body too large (max 1 MB).'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'Malformed JSON body.'));
      }
    });

    req.on('error', fail);
  });
}

export function sendJson(res, status, body, headers) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(json);
}

// Writes a { status, body?, headers? } handler result. A missing `body`
// (e.g. the 204 "no more questions" response) writes no content at all.
// `headers` (e.g. a Set-Cookie from the profile-select/delete routes) is
// merged in either way, so a headers-only response still gets them.
export function sendResult(res, result) {
  if (result.body === undefined) {
    res.writeHead(result.status, result.headers);
    res.end();
    return;
  }
  sendJson(res, result.status, result.body, result.headers);
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------
// Small, dependency-free cookie parse/serialize helpers -- profile
// resolution (src/routes/api.js) is the only current user, but this is
// generic enough to live alongside the rest of the HTTP plumbing rather than
// in the route file.

// Parses the `Cookie` request header into a plain { name: value } object.
// Returns {} when there is no Cookie header at all.
export function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    const value = part.slice(eq + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value; // malformed percent-encoding -- keep the raw value rather than throw
    }
  }
  return out;
}

// Builds a `Set-Cookie` header value. Always `Path=/` and `SameSite=Lax`,
// and deliberately never `Secure` -- this app runs over plain HTTP on
// localhost and the LAN, and `Secure` would make the browser silently drop
// the cookie there. Pass `maxAge` in seconds (omit to leave it a session
// cookie; 0 clears it immediately, e.g. when the selected profile is
// deleted).
export function serializeCookie(name, value, { maxAge } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'SameSite=Lax'];
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

// Serves a file out of public/. Path traversal is structurally impossible:
// the requested path is resolved to an absolute path and that path must
// still start with the resolved public/ directory before anything is read.
// Filtering the input string (blocking "..") is not enough -- encoded
// separators, alternate encodings, etc. can slip past a filter, but nothing
// slips past resolve()-then-prefix-check.
export async function serveStatic(res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'Malformed path.');
  }

  const relPath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const target = resolvePath(PUBLIC_DIR, relPath);

  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + sep)) {
    throw new HttpError(400, 'Invalid path.');
  }

  let data;
  try {
    data = await readFile(target);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR' || err.code === 'ENOTDIR') {
      throw new HttpError(404, 'Not found.');
    }
    throw err;
  }

  const type = CONTENT_TYPES[extname(target).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type });
  res.end(data);
}
