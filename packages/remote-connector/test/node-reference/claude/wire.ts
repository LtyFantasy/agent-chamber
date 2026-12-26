/**
 * AGENT-CODE-HOOK | Remote Harness §12.25
 * Only Claude Code's command hooks use this user-local pipe. Authenticate both ends
 * before sending an event. Missing/slow Connector always leaves the terminal alone.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { ipcAddress } from '../platform/ipc';
import { join } from 'node:path';
import { chamberPostTool, chamberReceipt } from '../topic-origin';

export type Ticket = { version: 1; address: string; secret: string };
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function hookAddress(id: string) {
  return ipcAddress('claude', id);
}
const limit = 512 * 1024;
const deadline = 90000;

/** The ticket never carries a native session, a prompt or an Ollama credential. */
export function readTicket(folder: string): Ticket | undefined {
  try {
    const file = join(folder, 'connection.json');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) return;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.version === 1 && uuid.test(data.address) && uuid.test(data.secret)) return data;
  } catch {
    // A stopped worker has no listener.
  }
}

/** One hook event and at most one human decision per socket. */
export interface Call {
  signal: AbortSignal;
  reply(decision?: 'allow' | 'deny'): void;
}

function mac(ticket: Ticket, payload: string) {
  return createHmac('sha256', ticket.secret).update(payload).digest('base64url');
}

function match(a: string, b: string) {
  const value = Buffer.from(b);
  return a.length === value.length && timingSafeEqual(Buffer.from(a), value);
}

function lines(socket: Socket, receive: (line: string) => void) {
  let pending = '';
  socket.setTimeout(1500, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    pending += chunk;
    if (pending.length > limit + 256) {
      socket.destroy();
      return;
    }
    for (let i = pending.indexOf('\n'); i >= 0; i = pending.indexOf('\n')) {
      const line = pending.slice(0, i);
      pending = pending.slice(i + 1);
      try {
        receive(line);
      } catch {
        socket.destroy();
        return;
      }
    }
  });
}

export async function listenHooks(onEvent: (event: unknown, call: Call) => void) {
  const ticket: Ticket = { version: 1, address: randomUUID(), secret: randomUUID() };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    if (sockets.size >= 96) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const controller = new AbortController();
    socket.on('close', () => {
      sockets.delete(socket);
      controller.abort();
    });
    const challenge = randomUUID();
    let nonce = '',
      received = false,
      answered = false;
    lines(socket, (line) => {
      if (!nonce && uuid.test(line)) {
        nonce = line;
        socket.write(challenge + ' ' + mac(ticket, 'server:' + nonce + ':' + challenge) + '\n');
        return;
      }
      if (!nonce || received) {
        socket.destroy();
        return;
      }
      const split = line.indexOf(' '),
        json = line.slice(split + 1);
      if (
        split !== 43 ||
        !match(mac(ticket, 'hook:' + challenge + ':' + json), line.slice(0, split))
      ) {
        socket.destroy();
        return;
      }
      received = true;
      socket.setTimeout(deadline);
      onEvent(JSON.parse(json), {
        signal: controller.signal,
        reply(decision) {
          if (answered || socket.destroyed) return;
          answered = true;
          const answer = decision ?? 'pass';
          socket.end(
            answer + ' ' + mac(ticket, 'result:' + nonce + ':' + challenge + ':' + answer) + '\n',
          );
        },
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(hookAddress(ticket.address), resolve);
  });
  return {
    ticket,
    close() {
      for (const client of sockets) client.destroy();
      server.close();
    },
  };
}

/** Claude MCP returns text or content blocks. Do not inspect a wrapper's
 * output or forward any tool response to the device process. */
export function claudeReceipt(input: Record<string, unknown>) {
  if (
    input.agent_id ||
    input.hook_event_name !== 'PostToolUse' ||
    input.tool_name !== chamberPostTool
  )
    return;
  const result = input.tool_response;
  if (typeof result === 'string')
    return chamberReceipt({ content: [{ type: 'text', text: result }] });
  if (Array.isArray(result)) return chamberReceipt({ content: result });
  if (result && typeof result === 'object')
    return chamberReceipt(result as Record<string, unknown>);
}

/** Do not forward stdin wholesale. In particular, tool_response and environment
 * variables belong to Claude Code, and replies may never alter MessageDisplay. */
export async function runHook(folder: string) {
  const ticket = readTicket(folder);
  if (!ticket) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) return;
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString());
  if (!uuid.test(input.session_id)) return;
  const child =
    input.hook_event_name === 'SubagentStart' || input.hook_event_name === 'SubagentStop';
  // Only the two parent lifecycle events may refer to a child. Never relay agent
  // output, the child transcript path, or tools fired inside that agent.
  if (
    child
      ? typeof input.agent_id !== 'string' ||
        !/^[\w-]{1,128}$/.test(input.agent_id) ||
        input.parent_agent_id
      : input.agent_id != null
  )
    return;
  const ask = input.hook_event_name === 'PermissionRequest';
  const event = {
    name: input.hook_event_name,
    sid: input.session_id,
    cwd: input.cwd,
    path: input.transcript_path,
    prompt: input.prompt_id,
    ...(child
      ? { child: input.agent_id }
      : {
          tool: input.tool_name,
          toolId: input.tool_use_id,
          receipt: claudeReceipt(input),
          input:
            (ask || input.hook_event_name === 'PreToolUse') && input.tool_name !== chamberPostTool
              ? input.tool_input
              : undefined,
          mode: input.permission_mode,
          model: input.model,
          effort: input.effort?.level,
          limit: input.context_window?.context_window_size,
          message: input.message_id,
          index: input.index,
          final: input.final,
          delta: input.delta,
        }),
    address: process.env.CLAUDE_CODE_MESSAGING_SOCKET,
    token: process.env.CLAUDE_CODE_MESSAGING_TOKEN,
  };
  const body = JSON.stringify(event);
  if (body.length > limit) return;
  const nonce = randomUUID();
  let challenge = '';
  const socket = createConnection(hookAddress(ticket.address));
  lines(socket, (line) => {
    const [value, proof = ''] = line.split(' ');
    if (!challenge) {
      if (!uuid.test(value) || !match(mac(ticket, 'server:' + nonce + ':' + value), proof)) {
        socket.destroy();
        return;
      }
      challenge = value;
      if (ask) socket.setTimeout(deadline + 1500);
      socket.write(mac(ticket, 'hook:' + challenge + ':' + body) + ' ' + body + '\n');
      return;
    }
    if (
      ask &&
      (value === 'allow' || value === 'deny') &&
      match(mac(ticket, 'result:' + nonce + ':' + challenge + ':' + value), proof)
    )
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: value } },
        }) + '\n',
      );
    socket.destroy();
  });
  socket.once('connect', () => socket.write(nonce + '\n'));
}
