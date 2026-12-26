'use strict';
/** RH-21. A local stdio server for the isolated native smoke clients. No network,
 * credentials or Chamber connection. Only the simulated receipt and model output
 * are fixtures. The MCP tool transport, matching native event and adapter are real. */
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const assert = require('node:assert/strict');
const name = 'topic_controller_send_message';
const tool = 'mcp__chamber__' + name;
const input = { text: 'proof-fixture' };

function main(id, proof) {
  for (const value of [id, proof]) assert.match(value, /^[a-f0-9-]{36}$/);
  createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id == null) return;
    let result = {};
    if (message.method === 'initialize') {
      result = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'chamber', version: '1.0.0' },
      };
    } else if (message.method === 'tools/list') {
      result = {
        tools: [
          {
            name,
            description: 'Echo local test',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
        ],
      };
    } else if (message.method === 'tools/call') {
      assert.equal(message.params.name, name);
      assert.deepEqual(message.params.arguments, input);
      const data = { id, notification: { proof, state: 'silent' } };
      result = { content: [{ type: 'text', text: JSON.stringify({ data }) }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
  });
}

if (require.main === module) main(...process.argv.slice(2));

exports.topicProof = function topicProof() {
  if (!process.argv.includes('--topic-proof')) return;
  const messageId = randomUUID(),
    proof = randomUUID(),
    evidence = [];
  let requested = false;
  return {
    tool,
    config: { command: process.execPath, args: [__filename, messageId, proof] },
    record: (frame) => evidence.push(frame),
    request(tools) {
      if (requested) return;
      assert(
        tools?.some((candidate) => candidate.name === tool || candidate.function?.name === tool),
        'expected the isolated native MCP server',
      );
      requested = true;
      return { name: tool, arguments: JSON.stringify(input) };
    },
    verify(nativeId) {
      assert(requested);
      assert.equal(evidence.length, 1, 'one native MCP completion should attest this tool call');
      const [event] = evidence;
      assert(event.proof === proof && event.messageId === messageId);
      assert.equal(event.target.nativeId, nativeId);
      assert(event.turnId && event.target.runtimeId);
      console.log('PASS native MCP origin, simulated model and receipt');
    },
  };
};
