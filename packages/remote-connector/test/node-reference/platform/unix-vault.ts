/** AGENT-CODE-HOOK | Remote Harness §12.26
 * User-local key kept apart from the state and journal. This works in a
 * headless user session without a graphical keyring. It protects a
 * copied state directory, not a compromised account or a full home backup.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createPrivate, privateDirectory, privateFile } from './unix';

// LaunchAgents don't inherit the shell's XDG overrides. Always use the same
// user-local macOS path even when installed from an SSH session.
const mac = process.platform === 'darwin';
function userKey(create: boolean) {
  const root = mac ? undefined : process.env.XDG_CONFIG_HOME;
  const config = privateDirectory(
    join(
      root && isAbsolute(root) ? root : join(homedir(), '.config'),
      'agent-chamber',
      'connector',
    ),
    create,
  );
  const path = join(config, mac ? 'macos.key' : 'profile.key');
  if (create && !privateFile(path, 32)) {
    try {
      createPrivate(path, randomBytes(32));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  const key = privateFile(path, 32);
  if (key?.length !== 32) throw Error('Missing or invalid local key');
  return key;
}

const magic = Buffer.from(mac ? 'AC-M1' : 'AC-L1');
export function unixProtect(operation: 'Protect' | 'Unprotect', bytes: Buffer) {
  const key = userKey(operation === 'Protect');
  try {
    if (operation === 'Protect') {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(magic);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([magic, iv, cipher.getAuthTag(), encrypted]);
    }
    const offset = magic.length;
    if (bytes.length < offset + 28 || !magic.equals(bytes.subarray(0, offset)))
      throw Error('Invalid credential');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(offset, offset + 12));
    decipher.setAAD(magic);
    decipher.setAuthTag(bytes.subarray(offset + 12, offset + 28));
    return Buffer.concat([decipher.update(bytes.subarray(offset + 28)), decipher.final()]);
  } finally {
    key.fill(0);
  }
}
