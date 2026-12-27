/** Site releases follow GitHub stable tags. Connector versions have a separate lifecycle. */
export const SITE_RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
export const SITE_RELEASE_REPOSITORY = 'LtyFantasy/agent-chamber';
export const SITE_RELEASE_URL = 'https://github.com/' + SITE_RELEASE_REPOSITORY + '/releases/tag/v';

export const SITE_UPDATE_COMPARISONS = [
  'newer',
  'current',
  'ahead',
  'unknown',
  'unavailable',
] as const;
export const SITE_UPDATE_STATES = [
  'idle',
  'checking',
  'backup',
  'building',
  'verifying',
  'succeeded',
  'failed',
] as const;

export interface SiteUpdate {
  currentVersion: string;
  /** Time of the last GitHub check, including failed checks. */
  checkedAt: string;
  /** "newer" means the release is newer than the server. */
  comparison: (typeof SITE_UPDATE_COMPARISONS)[number];
  release: { version: string; notes: string; url: string } | null;
  /** Absent on manual installations. A completed run survives a backend restart. */
  host: { state: (typeof SITE_UPDATE_STATES)[number]; version: string | null } | null;
}

/** Terminal results remain visible after the server restarts. */
export function isSiteUpdateRunning(host: SiteUpdate['host']): boolean {
  return !!host && !['idle', 'failed', 'succeeded'].includes(host.state);
}
