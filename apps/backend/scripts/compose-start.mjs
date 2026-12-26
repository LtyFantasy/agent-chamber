// The Docker daemon restores containers independently. Compose's depends_on checks
// only run during compose up, so wait for the services needed by one-time bootstrap.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const maxRetries = 5;

async function healthy(url, signal) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

// Poll only until the first successful probe. A crash after startup is handed
// back to Docker, giving the next container start its own failure budget.
async function waitFor(url, signal) {
  while (!signal.aborted && !(await healthy(url, signal))) {
    await delay(2000, undefined, { signal });
  }
}

async function runChild(args, probe, signal) {
  const child = spawn(process.execPath, args, { stdio: 'inherit' });
  const stop = () => child.kill(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  const controller = new AbortController();
  let ready = false;
  const check = waitFor(probe, controller.signal)
    .then(() => {
      ready = !controller.signal.aborted;
    })
    .catch((error) => {
      if (!controller.signal.aborted) throw error;
    });
  try {
    await once(child, 'exit');
    return ready;
  } finally {
    controller.abort();
    signal.removeEventListener('abort', stop);
    await check;
  }
}

async function supervise(role, args, signal) {
  if (!['backend', 'mcp'].includes(role) || args.length === 0)
    throw new Error('Invalid service command');
  const api = role === 'backend';
  // TypeORM handles PostgreSQL connection retries. MinIO bucket setup only
  // runs once and MCP reads the API specification only at startup.
  const dependency = api
    ? 'http://minio:9000/minio/health/ready'
    : 'http://backend:8743/api/v1/health';
  const probe = api ? 'http://127.0.0.1:8743/api/v1/health' : 'http://127.0.0.1:8745/health';
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await waitFor(dependency, signal);
    if (signal.aborted) return;
    const ready = await runChild(args, probe, signal);
    if (signal.aborted || ready) return;
    if (attempt < maxRetries) {
      console.error(`[${role}] startup failed, retry ${attempt + 1}/${maxRetries}`);
      await delay(1000 * 2 ** attempt, undefined, { signal });
    }
  }
  // Exiting here would let unless-stopped repeat all migrations indefinitely.
  // Keep the port closed and allow an explicit stop/restart after diagnosis.
  console.error(
    `[${role}] startup halted after ${maxRetries} retries. Check logs, fix the cause and restart ${role}.`,
  );
  while (!signal.aborted) await delay(60_000, undefined, { signal });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const shutdown = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT']) {
    process.on(name, () => shutdown.abort(name));
  }
  try {
    await supervise(process.argv[2], process.argv.slice(3), shutdown.signal);
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  }
}
