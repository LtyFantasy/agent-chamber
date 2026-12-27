/**
 * AGENT-CODE-HOOK | docs/integrations/oss-dual-repo.md §7
 * scripts/site-upgrade.sh 只接受一行固定请求。收到第一行即断开，不能等容器重建后才答复。
 */
import { createConnection } from 'node:net';
import { SITE_RELEASE_VERSION, SITE_UPDATE_STATES, type SiteUpdate } from '@agent-chamber/shared';

const SOCKET = '/run/chamber-upgrade/control.sock';
const REPLY_LIMIT = 96;
const HOST_TIMEOUT_MS = 3000;

type HostReply = SiteUpdate['host'] | 'conflict';

function parseReply(line: string): HostReply {
  if (line === 'conflict') return 'conflict';
  if (line === 'idle') return { state: 'idle', version: null };
  const [name, version, extra] = line.split(' ');
  const state = SITE_UPDATE_STATES.find((s) => s === name);
  if (!state || state === 'idle' || extra !== undefined || !SITE_RELEASE_VERSION.test(version))
    return null;
  return { state, version };
}

/** Socket 不存在/无权/超时一律保留人工路径。提交断线只允许读回状态，绝不重发。 */
export function queryHost(current: string, target?: string): Promise<HostReply> {
  if (
    !SITE_RELEASE_VERSION.test(current) ||
    (target !== undefined && !SITE_RELEASE_VERSION.test(target))
  ) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const socket = createConnection(SOCKET);
    const finish = (reply: HostReply) => {
      socket.destroy();
      resolve(reply);
    };
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(HOST_TIMEOUT_MS);
    socket.on('connect', () => {
      socket.write(target ? 'start ' + current + ' ' + target + '\n' : 'status ' + current + '\n');
    });
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.length > REPLY_LIMIT) finish(null);
      else if (data.includes('\n')) finish(parseReply(data.split('\n', 1)[0]));
    });
    socket.on('timeout', () => finish(null));
    socket.on('error', () => finish(null));
    socket.on('end', () => finish(null));
  });
}
