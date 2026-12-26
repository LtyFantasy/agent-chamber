/**
 * AGENT-CODE-HOOK | Remote Harness §4、§12.25
 * Manage our exact user hook entries, retaining other hooks, comments, credential
 * helpers and permissions. Do not turn a user-removed entry back on at startup.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  applyEdits,
  modify,
  parse,
  parseTree,
  findNodeAtLocation,
  createScanner,
  SyntaxKind,
  type ParseError,
} from 'jsonc-parser';
import { privateDirectory } from '../platform/unix';
import { directory } from '../pairing';
import { readTicket, type Ticket } from './wire';

const events = [
  'SessionStart',
  'UserPromptSubmit',
  'MessageDisplay',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'Notification',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SessionEnd',
] as const;
const managed = 'chamber-remote';
export const defaultClaudeHome = () => join(homedir(), '.claude');

export function smallFile(path: string, limit = 1024 * 1024) {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
    throw Error('Unexpected profile file');
  return readFileSync(path, 'utf8');
}

function replace(file: string, before: string | undefined, after: string) {
  if (before === after) return;
  const tmp = file + '.' + randomUUID();
  writeFileSync(tmp, after, { flag: 'wx', mode: 0o600 });
  try {
    if (smallFile(file) !== before) throw Error('Profile changed');
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

/** Use absolute paths in both Windows and Bash. Reject shell expansions in the
 * installation path instead of interpolating a project path into a command. */
function command(folder: string) {
  const quoted = (value: string) => {
    if (/["$%!\x60\x00-\x1f]/.test(value)) throw Error('Unsupported hook path');
    return '"' + value.replaceAll('\\', '/') + '"';
  };
  const sea = (require('node:sea') as { isSea(): boolean }).isSea();
  return (
    quoted(process.execPath) +
    (sea ? '' : ' ' + quoted(join(__dirname, '../entry.js'))) +
    ' claude-hook ' +
    quoted(folder)
  );
}

function entry(event: string, cmd: string) {
  return {
    hooks: [{ type: 'command', command: cmd, timeout: event === 'PermissionRequest' ? 95 : 3 }],
  };
}
function settings(raw: string) {
  const errors: ParseError[] = [];
  const obj = parse(raw, errors, { allowTrailingComma: true });
  if (
    errors.length ||
    !obj ||
    typeof obj !== 'object' ||
    Array.isArray(obj) ||
    ('hooks' in obj && (!obj.hooks || typeof obj.hooks !== 'object' || Array.isArray(obj.hooks)))
  )
    throw Error('Invalid Claude settings');
  return obj;
}

function edit(raw: string, path: (string | number)[], data: unknown) {
  return applyEdits(raw, modify(raw, path, data, {}));
}

/** Remove just the AST node and its separator. jsonc-parser's array delete
 * can leave a trailing brace on compact arrays and can remove user comments. */
function removeEntry(raw: string, name: string, index: number) {
  const tree = parseTree(raw, [], { allowTrailingComma: true });
  const group = tree && findNodeAtLocation(tree, ['hooks', name]);
  const node = group?.children?.[index];
  if (!node || !group?.children) throw Error('Hook changed');
  const edits = [{ offset: node.offset, length: node.length, content: '' }];
  const scan = createScanner(raw, true);
  scan.setPosition(node.offset + node.length);
  if (scan.scan() === SyntaxKind.CommaToken) {
    edits.push({ offset: scan.getTokenOffset(), length: 1, content: '' });
  } else if (index > 0) {
    const previous = group.children[index - 1];
    scan.setPosition(previous.offset + previous.length);
    if (scan.scan() !== SyntaxKind.CommaToken) throw Error('Hook separator changed');
    edits.unshift({ offset: scan.getTokenOffset(), length: 1, content: '' });
  }
  return applyEdits(raw, edits);
}

function ownedEntry(value: unknown, name: string, cmd: string) {
  return JSON.stringify(value) === JSON.stringify(entry(name, cmd));
}

/** A listener is not permission. Respect changes to the user's hooks even
 * while the original native process is still running. */
export function hooksCurrent(home: string, ticket: Ticket, owner: string) {
  try {
    const folder = directory(join(home, managed)).cwd;
    const active = readTicket(folder);
    if (active?.address !== ticket.address || active.secret !== ticket.secret) return false;
    const marker = JSON.parse(smallFile(join(folder, 'hooks.json'), 8192) ?? 'null');
    if (!marker || marker.owner !== owner || marker.command !== command(folder)) return false;
    const raw = smallFile(join(home, 'settings.json'));
    if (!raw) return false;
    const config = settings(raw.replace(/^\uFEFF/, ''));
    return (
      config.disableAllHooks !== true &&
      events.every(
        (name) =>
          config.hooks?.[name]?.filter((x: unknown) => ownedEntry(x, name, marker.command))
            .length === 1,
      )
    );
  } catch {
    return false;
  }
}

export function configureHooks(home: string, ticket?: Ticket, owner?: string) {
  if (!existsSync(home)) return;
  const dir = directory(home).cwd;
  const file = join(dir, 'settings.json');
  const folder = join(dir, managed);
  if (!existsSync(folder)) {
    if (!ticket) return;
    mkdirSync(folder, { mode: 0o700 });
  }
  directory(folder);
  if (process.platform !== 'win32') privateDirectory(folder);
  const marker = join(folder, 'hooks.json');
  const before = smallFile(file);
  const bom = before?.startsWith('\uFEFF') ? '\uFEFF' : '';
  let raw = before?.slice(bom.length) ?? '{}\n';
  const config = settings(raw);
  const prior = smallFile(marker, 8192);
  if (!ticket && !prior) return;
  const old = prior ? JSON.parse(prior) : undefined;
  // Each user profile has one listener owner, including after a worker swap.
  // A different state directory must not take over a live installation.
  if (owner && old && old.owner !== owner) return;
  if (
    old &&
    (old.version !== 1 || typeof old.command !== 'string' || !old.command.includes(' claude-hook '))
  )
    return;
  if (ticket && config.disableAllHooks === true) return;
  const next = ticket ? command(folder) : undefined;
  const descriptor = join(folder, 'connection.json');
  const prevTicket = smallFile(descriptor, 1024);
  if (prevTicket !== undefined && !readTicket(folder)) return;
  // Migrate a RH-14 marker once. Later deletions remain an explicit opt-out.
  const owned = old?.created ?? events.filter((name) => !config.hooks?.[name]);
  const empty = old?.empty ?? !config.hooks;
  for (const name of events) {
    const groups = config.hooks?.[name] ?? [];
    if (!Array.isArray(groups)) return;
    const index = old
      ? groups.findIndex(
          (x: unknown) => JSON.stringify(x) === JSON.stringify(entry(name, old.command)),
        )
      : -1;
    const ours = groups.filter((x: { hooks?: { command?: string }[] }) =>
      x?.hooks?.some((h) => h?.command?.includes(' claude-hook ')),
    );
    if (ticket) {
      const upgrade =
        old &&
        old.subagents === undefined &&
        (name === 'SubagentStart' || name === 'SubagentStop') &&
        !ours.length;
      if (upgrade && !config.hooks?.[name]) owned.push(name);
      if (old && !upgrade ? index < 0 || ours.length !== 1 : ours.length) return;
      if (old?.command === next && !upgrade) continue;
      if (index < 0) raw = edit(raw, ['hooks', name, -1], entry(name, next!));
      else raw = edit(raw, ['hooks', name, index, 'hooks', 0, 'command'], next);
    } else if (index >= 0) {
      raw =
        groups.length === 1 && owned.includes(name)
          ? edit(raw, ['hooks', name], undefined)
          : removeEntry(raw, name, index);
    }
  }
  const result = settings(raw);
  if (!ticket && empty && result.hooks && !Object.keys(result.hooks).length)
    raw = edit(raw, ['hooks'], undefined);
  if (ticket) {
    if (
      !events.every((name) =>
        result.hooks?.[name]?.some(
          (x: unknown) => JSON.stringify(x) === JSON.stringify(entry(name, next!)),
        ),
      )
    )
      return;
    replace(descriptor, prevTicket, JSON.stringify(ticket));
  }
  try {
    if (before !== undefined || ticket) replace(file, before, bom + raw);
    if (ticket)
      replace(
        marker,
        prior,
        JSON.stringify({
          version: 1,
          owner,
          command: next,
          created: owned,
          empty,
          subagents: true,
        }),
      );
    else {
      if (prior !== undefined && smallFile(marker) === prior) unlinkSync(marker);
      if (prevTicket !== undefined && smallFile(descriptor) === prevTicket) unlinkSync(descriptor);
    }
  } catch (error) {
    if (ticket) dropTicket(home, ticket);
    throw error;
  }
  return folder;
}

/** An older worker must never tear down a replacement worker's pipe. */
export function dropTicket(home: string, ticket: Ticket) {
  try {
    const dir = directory(join(home, managed)).cwd;
    if (readTicket(dir)?.address === ticket.address) unlinkSync(join(dir, 'connection.json'));
  } catch {
    /* No listener can accept an expired ticket. */
  }
}

export function removeClaudeHooks(owner: string) {
  if (owner) configureHooks(defaultClaudeHome(), undefined, owner);
}
