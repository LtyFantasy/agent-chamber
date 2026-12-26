/**
 * AGENT-CODE-HOOK | Remote Harness §3.2、§4.2、§12.29
 * Only pass an already matched grant. Its canonical cwd identifies the native
 * working directory. Do not infer the project root from this path or a label.
 */
import { sessionDirectorySchema, type SessionDirectory } from '@agent-chamber/remote-protocol';
import type { WorkspaceGrant } from './pairing';

/** Native epoch milliseconds or a zoned native timestamp. No clock fallback. */
export function nativeTime(value: unknown): string | undefined {
  const ms =
    typeof value === 'string' && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(value)
      ? Date.parse(value)
      : value;
  if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms < 253402300800000)
    return new Date(ms).toISOString();
}

export function sessionDirectory(
  grant: WorkspaceGrant,
  fields: { createdAt?: unknown; lastActivityAt?: unknown; projectRootKnown?: boolean },
): SessionDirectory | undefined {
  const os = process.platform;
  if (os !== 'linux' && os !== 'win32' && os !== 'darwin') return;
  const createdAt = nativeTime(fields.createdAt);
  const lastActivityAt = nativeTime(fields.lastActivityAt);
  const metadata = {
    os,
    origin: false,
    ...(createdAt && { createdAt }),
    ...(lastActivityAt && { lastActivityAt }),
  } as const;
  const parsed = sessionDirectorySchema.safeParse({
    ...metadata,
    cwd: grant.cwd,
    ...(fields.projectRootKnown && { projectRoot: grant.cwd }),
  });
  return parsed.success ? parsed.data : metadata;
}

/** Preserve snapshots already handed to the sequenced outbox. */
export function markActivity(
  directory: SessionDirectory | undefined,
  native: unknown,
): SessionDirectory | undefined {
  const at = nativeTime(native);
  return directory && at && (!directory.lastActivityAt || directory.lastActivityAt < at)
    ? { ...directory, lastActivityAt: at }
    : directory;
}
