// Entry point: opens the real DB, loads catalog and bank (failing loudly on
// invalid content), and serves the HTTP API + static frontend built in
// src/routes/api.js. Adds no logic of its own -- see that file and
// sessions.js / stats.js / blueprint.js for where the real decisions live.

import { networkInterfaces } from 'node:os';
import { createServer } from './src/routes/api.js';
import { openDb } from './src/db.js';
import { loadCatalog } from './src/content/catalog.js';
import { loadBank } from './src/content/loader.js';

// node:sqlite (src/db.js) is only available from Node 24 onward. On an
// older Node the failure is the opaque `ERR_UNKNOWN_BUILTIN_MODULE:
// node:sqlite` thrown from deep inside the import chain, which does not
// say what to do about it. Fail fast here instead, before that import even
// runs, with a message that names the actual requirement.
const REQUIRED_NODE_MAJOR = 24;
if (Number(process.versions.node.split('.')[0]) < REQUIRED_NODE_MAJOR) {
  console.error(
    `ACT Quiz requires Node.js >= ${REQUIRED_NODE_MAJOR} (this app uses node:sqlite). ` +
    `You are running Node ${process.versions.node}. Please upgrade Node and try again.`
  );
  process.exit(1);
}

const PORT = Number(process.env.PORT ?? 3030);

// Dev mode ("npm run dev", see scripts/dev.js) restarts this process on
// file changes via Node's built-in --watch flag; this flag is only about
// what the *server* does differently while that's happening (the dev-only
// SSE reload channel in src/routes/api.js, and the startup banner below).
//
// Detected via an env var set by scripts/dev.js rather than by inspecting
// how node was invoked: process.execArgv (the node-level flags Node was
// started with) does NOT contain "--watch" under Node 24 -- watch mode
// re-execs internally and execArgv ends up holding a fixed list of default
// flag values instead, not the flags this process was actually launched
// with -- so that detection strategy does not work. An env var set by the
// launcher is a plain, reliable signal instead.
const DEV_MODE = process.env.ACT_DEV === '1';

function lanAddress() {
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return null;
}

let catalog;
let bank;
try {
  catalog = loadCatalog();
  bank = loadBank('content/questions', catalog);
} catch (err) {
  console.error('Failed to load question content:');
  console.error(err.message);
  process.exit(1);
}

const db = openDb();
const server = createServer({ db, bank, catalog, dev: DEV_MODE });

console.log(
  'Note: node:sqlite is an experimental Node.js feature. The ExperimentalWarning ' +
  'printed above (if any) is expected and safe to ignore -- it is left unsuppressed ' +
  'on purpose, because hiding a warning about an experimental dependency is the wrong instinct.'
);

server.listen(PORT, '0.0.0.0', () => {
  const lan = lanAddress();
  console.log(`ACT Quiz server listening:`);
  console.log(`  Local: http://localhost:${PORT}`);
  if (lan) console.log(`  LAN:   http://${lan}:${PORT}`);
  if (DEV_MODE) {
    console.log('  Live reload active -- the server restarts on file changes, and the browser will refresh once it reconnects.');
  }
});
