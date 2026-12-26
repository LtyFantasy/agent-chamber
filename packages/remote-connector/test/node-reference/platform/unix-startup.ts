/** AGENT-CODE-HOOK | Remote Harness §12.26、§12.28 */
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { ensureDirectory } from './unix';
import { StartupError } from './startup';

/** Validate the nearest existing ancestor even when the unit directory is
 * missing. Never chmod a shared directory or follow a redirected parent. */
export function checkStartupDirectory(
  folder: string,
  mode: 'preflight' | 'create' | 'inspect',
  issue: 'unsafe_unit_dir' | 'unsafe_wants_dir' | 'unsafe_launch_agents_dir',
) {
  const unsafe = () => new StartupError(issue, 'Unsafe user startup directory');
  if (!isAbsolute(folder)) throw unsafe();
  try {
    let st = lstatSync(folder, { throwIfNoEntry: false });
    if (!st && mode === 'create') {
      ensureDirectory(folder);
      st = lstatSync(folder);
    }
    if (!st) {
      let parent = dirname(folder);
      while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
      if (realpathSync.native(parent) !== parent || !lstatSync(parent).isDirectory())
        throw unsafe();
      if (mode === 'preflight') accessSync(parent, constants.W_OK | constants.X_OK);
      return false;
    }
    if (
      !st.isDirectory() ||
      st.uid !== process.getuid!() ||
      st.mode & 0o022 ||
      realpathSync.native(folder) !== resolve(folder)
    )
      throw unsafe();
    if (mode === 'preflight') accessSync(folder, constants.W_OK | constants.X_OK);
    return true;
  } catch (error) {
    if (error instanceof StartupError) throw error;
    throw new StartupError('startup_unavailable');
  }
}
