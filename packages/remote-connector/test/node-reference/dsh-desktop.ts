/**
 * AGENT-CODE-HOOK | Remote Harness §10.4、§12.23
 * Manage the stock Windows Desktop or Unix Web overlay.
 * Never reserialize settings or open Desktop credentials. An existing custom entry wins.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateDirectory } from './platform/unix';
import { directory } from './pairing';

declare const __CHAMBER_DSH_HOST__: string;
const yaml: { load(input: string): unknown } = require('js-yaml');
const marker = '# Agent Chamber Remote Harness (managed)';
const managed = 'chamber-remote';

function content(file: string) {
  if (!existsSync(file)) return;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024)
    throw Error('Unexpected Desktop file');
  return readFileSync(file, 'utf8');
}

// Compare immediately before the rename. A concurrent edit belongs to Desktop.
function replace(file: string, before: string | undefined, next: string) {
  if (before === next) return;
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
  try {
    if (content(file) !== before) throw Error('Desktop profile changed');
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

/** DSH rewrites long double-quoted paths with YAML line continuations when
 * saving preferences. Compare only the exact managed entry, preserving the
 * original byte range for uninstall. No guessing at altered or duplicate
 * registrations, even if their paths happen to match. */
function managedBlock(raw: string, expected: string) {
  const start = raw.indexOf(marker);
  if (start < 0 || (start > 0 && raw[start - 1] !== '\n')) return;
  const lines = raw.slice(start).split('\n');
  if (lines[0]?.trimEnd() !== marker || lines[1]?.trimEnd() !== '- insert:') return;
  let end = 2;
  while (end < lines.length && /^[ \t]/.test(lines[end])) end++;
  const block = lines.slice(0, end).join('\n') + (end < lines.length ? '\n' : '');
  const rest = raw.slice(0, start) + raw.slice(start + block.length);
  if (rest.includes(marker) || rest.includes(managed)) return;
  const normalized = block.replaceAll('\r\n', '\n');
  if (normalized === expected) return block;
  // Fold only DSH's escaped line breaks. Parsing the single entry also
  // checks escaping at a fold boundary without reserializing the overlay.
  if (normalized.replace(/\\\n[ \t]+/g, '') !== expected) return;
  if (JSON.stringify(yaml.load(block)) === JSON.stringify(yaml.load(expected))) return block;
}

/** Returns the descriptor only after checking the managed entry and the loaded source. */
export function prepareDesktop(home = homedir(), remove = false) {
  const desktop = process.platform === 'win32';
  if (!desktop && process.platform !== 'linux' && process.platform !== 'darwin') return;
  const profile = join(home, '.dsh', 'profiles', desktop ? 'desktop' : 'web');
  if (!existsSync(profile)) return;
  const dir = directory(profile).cwd;
  const manifest = JSON.parse(content(join(dir, 'package.json')) ?? '{}');
  if (
    manifest.name !== (desktop ? 'dsh-profile-desktop' : 'dsh-profile-web') ||
    !manifest.dsh?.profile?.bundles?.includes(
      desktop ? '@deepseek-ai/dsh-desktop-host' : '@deepseek-ai/dsh-web-app',
    )
  )
    return;
  const folder = join(dir, managed);
  const plugin = join(folder, 'host.cjs');
  const patch = join(dir, 'cordis.patch.yml');
  const old = content(patch);
  const raw = old ?? '';
  const entry =
    '- insert:\n    - id: ' +
    managed +
    '\n      name: ' +
    JSON.stringify(plugin.replaceAll('\\', '/')) +
    '\n';
  const block = marker + '\n' + entry;
  const existing = managedBlock(raw, block);
  const source =
    typeof __CHAMBER_DSH_HOST__ === 'string'
      ? __CHAMBER_DSH_HOST__
      : readFileSync(join(__dirname, '../scripts/dsh-host.cjs'), 'utf8');
  if (existsSync(folder)) directory(folder);
  if (!desktop && existsSync(folder)) privateDirectory(folder);
  const prior = content(plugin);
  if (
    prior !== undefined &&
    !prior.startsWith("'use strict';\n\n// Agent Chamber / Remote Harness §10.4") &&
    !prior.startsWith("'use strict';\r\n\r\n// Agent Chamber / Remote Harness §10.4")
  )
    return;
  if (remove) {
    if (!existing) return;
    const next = raw.replace(existing, '');
    if (next.includes(managed)) return;
    yaml.load(next);
    // Legacy hosts can leave their listener running after Cordis detaches
    // their services. Do not let a reinstall connect to that retired host.
    const file = join(folder, 'connection.json');
    let retiring: ReturnType<typeof descriptor>;
    try {
      if (prior !== undefined) retiring = descriptor(file);
    } catch {
      // Unknown files are not ours to remove.
    }
    replace(patch, old, next);
    if (prior !== undefined && content(plugin) === prior) unlinkSync(plugin);
    if (retiring) {
      try {
        const current = descriptor(file);
        if (current?.host === retiring.host && current.key === retiring.key) unlinkSync(file);
      } catch (error) {
        // A live Cordis effect can retire its own descriptor concurrently.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return;
  }
  if (!existing) {
    // If a user disabled or removed the entry, do not put it back automatically.
    if (prior !== undefined || raw.includes(managed) || raw.includes(marker)) return;
    const entries = yaml.load(raw);
    if (entries !== undefined && !Array.isArray(entries)) return;
    const prefix = raw.replace(/^\[\][ \t]*(?=\r?$)/m, '');
    const next = prefix + (prefix && !prefix.endsWith('\n') ? '\n' : '') + block;
    const after = yaml.load(next);
    if (
      !Array.isArray(after) ||
      JSON.stringify(after) !==
        JSON.stringify([...(entries ?? []), ...(yaml.load(entry) as unknown[])])
    )
      return;
    if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
    directory(folder);
    replace(plugin, undefined, source);
    try {
      replace(patch, old, next);
    } catch (err) {
      if (content(plugin) === source && !content(patch)?.includes(managed)) unlinkSync(plugin);
      throw err;
    }
  } else {
    replace(plugin, prior, source);
  }
  return join(folder, 'connection.json');
}

export function descriptor(file: string) {
  const raw = content(file);
  if (!raw) return;
  const { host, key, version } = JSON.parse(raw);
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  if (
    version !== 1 ||
    typeof host !== 'string' ||
    typeof key !== 'string' ||
    !uuid.test(host) ||
    !uuid.test(key)
  )
    return;
  return { host, key };
}
