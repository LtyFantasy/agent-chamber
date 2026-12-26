/** RH-22. Only the official Claude Agent SDK may perform a native rename. */
import { join } from 'node:path';
import { directory } from '../pairing';
import { defaultClaudeHome } from './hooks';
import { label, readSlice, summarize, transcriptPath } from './history';
import { sameDirectory } from './native';
import type { ClaudeSession } from './session';

/** SDK lookup normally searches related worktrees too. Require the exact canonical
 * project file to exist and match the opened identity before invoking it. */
function source(home: string, entry: ClaudeSession) {
  const { sid, file, grant, transcriptIdentity } = entry;
  if (!file || !transcriptIdentity || !entry.opened) return;
  const config = directory(process.env.CLAUDE_CONFIG_DIR || defaultClaudeHome()).cwd;
  if (!sameDirectory(directory(home).cwd, config)) return;
  const dir = directory(grant.cwd).cwd;
  const project = dir.replace(/[^a-zA-Z0-9]/g, '-');
  if (
    project.length > 200 ||
    !sameDirectory(file, join(config, 'projects', project, sid + '.jsonl'))
  )
    return;
  if (!transcriptPath(home, file, sid)) return;
  const tail = readSlice(file, sid, { bytes: 65536 });
  if (tail.identity !== transcriptIdentity || tail.next !== tail.size || !tail.size) return;
  const row = summarize({ path: file, sid, updated: 0 });
  if (!row || !sameDirectory(row.cwd, dir)) return;
  return { dir, size: tail.size, identity: tail.identity, title: row.title };
}

/** Load lazily, and never trust a title cached by a previous worker or a stale PID record. */
export async function verifyTitle(home: string, entry: ClaudeSession) {
  try {
    const before = source(home, entry);
    if (!before) return;
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const info = await sdk.getSessionInfo(entry.sid, { dir: before.dir });
    const after = source(home, entry);
    if (
      !after ||
      after.identity !== before.identity ||
      !info ||
      info.sessionId !== entry.sid ||
      !info.cwd ||
      !sameDirectory(info.cwd, after.dir) ||
      info.fileSize !== after.size ||
      ![undefined, after.title].includes(info.customTitle) ||
      (info.customTitle && !label(info.customTitle, 512))
    )
      return;
    entry.authorizeRename(after.identity, after.title);
    return { ...after, sdk };
  } catch {
    return;
  }
}
