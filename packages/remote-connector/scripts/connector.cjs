#!/usr/bin/env node
// Workspace convenience only. Installed builds have a native entry point.
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const windows = process.platform === 'win32';
const bin = resolve(
  __dirname,
  '../dist',
  windows ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
  windows ? 'chamber-connector.exe' : 'chamber-connector',
);
const p = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit' });
if (p.error)
  console.error(
    'Build this platform with the matching package script before running the workspace CLI.',
  );
process.exitCode = p.status ?? 1;
