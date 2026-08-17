// Cross-platform launcher for `npm run dev`.
//
// The goal is `node --watch server.js` with an ACT_DEV=1 env var set for
// the server to detect. Setting an env var before a command differs by
// shell -- `ACT_DEV=1 node server.js` works in POSIX shells but is a syntax
// error in cmd.exe, and `set ACT_DEV=1 && node server.js` is the reverse --
// so neither belongs directly in package.json's "dev" script if this has to
// work on Windows without a `cross-env`-style dependency. Doing it here, in
// plain Node, sidesteps the shell entirely: this file only ever runs
// through `node scripts/dev.js`, identical on every platform.
//
// (process.execArgv, the other candidate for detecting --watch from inside
// server.js, does NOT contain "--watch" under Node 24 -- it holds a fixed
// list of default flag values instead -- so that approach was tried and
// dropped in favor of this one.)
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['--watch', 'server.js'], {
  stdio: 'inherit',
  env: { ...process.env, ACT_DEV: '1' },
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
