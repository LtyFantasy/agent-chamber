/** Real HTTP capture for the mapper and proxy. Only the loopback test server receives requests. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ToolMapper } from '../mapper/tool-mapper';
import type { JSONSchema, ParsedOperation } from '../types';
import { HttpProxy } from './http-proxy';

describe('AutoMCP request body reconstruction over HTTP', () => {
  const received: { path: string; method: string; data: unknown }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const payload = Buffer.concat(chunks).toString('utf8');
      let data: unknown;
      try {
        data = payload ? JSON.parse(payload) : undefined;
      } catch {
        res.writeHead(400).end('Invalid JSON');
        return;
      }
      received.push({ path: req.url!, method: req.method!, data });
      res.setHeader('Content-Type', 'application/json');
      res.end('{"accepted":true}');
    });
  });
  const mapper = new ToolMapper();
  let proxy: HttpProxy;
  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    proxy = new HttpProxy(`http://127.0.0.1:${port}/api/v1`);
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    received.length = 0;
  });

  const operation = (schema: JSONSchema, update = false): ParsedOperation => ({
    operationId: update ? 'TaskController_updateMilestone' : 'TaskController_createMilestone',
    method: update ? 'patch' : 'post',
    path: '/api/v1/tasks/milestones' + (update ? '/{id}' : ''),
    responses: {},
    parameters: update
      ? [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }]
      : [],
    requestBody: { required: true, contentType: 'application/json', schema },
  });

  it.each([false, true])(
    'sends named properties whether or not body is present (update=%p)',
    async (update) => {
      const mapping = mapper.mapOperation(
        operation(
          {
            type: 'object',
            properties: {
              name: { type: 'string' },
              boardId: { type: 'string' },
              body: { type: 'string' },
            },
          },
          update,
        ),
      );
      const fields = { boardId: 'board', name: 'Release' };
      const route = update ? { id: 'milestone' } : {};
      for (const data of [fields, { ...fields, body: 'Notes' }, { ...fields, body: '' }]) {
        await proxy.execute(mapping, { ...route, ...data });
        expect(received.pop()).toEqual({
          method: update ? 'PATCH' : 'POST',
          path: '/api/v1/tasks/milestones' + (update ? '/milestone' : ''),
          data,
        });
      }
    },
  );

  it('keeps a one-field object distinct from a scalar and query arguments', async () => {
    const op = operation({ type: 'object', properties: { body: { type: 'string' } } });
    op.parameters.push({ name: 'body', in: 'query', required: false, schema: { type: 'string' } });
    await proxy.execute(mapper.mapOperation(op), { body: 'Notes', query_body: 'filter' });
    expect(received).toEqual([
      { method: 'POST', path: '/api/v1/tasks/milestones?body=filter', data: { body: 'Notes' } },
    ]);
  });

  it('unwraps only explicitly mapped whole values, including arrays and free-form objects', async () => {
    for (const [schema, value] of [
      [{ type: 'string' }, 'Notes'],
      [{ type: 'string' }, 'true'],
      [{ type: 'string' }, ' 123 '],
      [{ type: 'boolean' }, false],
      [{ type: 'number' }, 0],
      [{ type: 'array', items: { type: 'string' } }, ['a', 'b']],
      [{ type: 'object' }, { body: 'keep', title: 'release' }],
    ] as [JSONSchema, unknown][]) {
      await proxy.execute(mapper.mapOperation(operation(schema)), { body: value });
      expect(received.pop()?.data).toEqual(value);
    }
  });
});
