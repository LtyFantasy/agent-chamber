/** Real loopback HTTP proves existing client/tool projection: body details survive, headers do not. */
import { createServer, type Server } from 'http';
import { AddressInfo } from 'net';
import { spacePage } from './_space-page.fixture';
import { validateDiagramTool } from './validate-diagram';

describe('Diagram 429 MCP error projection over real HTTP', () => {
  let server: Server;
  let baseUrl: string;
  let busy = true;
  let posts = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') {
        res.end(
          JSON.stringify({
            code: 200,
            message: 'success',
            data: spacePage([{ id: 'space-1', name: 'Fixture', slug: 'fixture' }]),
          }),
        );
        return;
      }
      posts++;
      res.statusCode = 429;
      res.setHeader(busy ? 'Retry-After' : 'Retry-After-actor', busy ? '1' : '59');
      res.end(
        JSON.stringify({
          code: 429,
          message: busy ? 'Diagram renderer is busy' : 'ThrottlerException: Too Many Requests',
          data: busy ? { reason: 'diagram_renderer_busy', retryAfterSeconds: 1 } : null,
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it.each([true, false])(
    'busy=%s: preserves status/code and only body-derived details without inventing header visibility',
    async (isBusy) => {
      busy = isBusy;
      posts = 0;
      const result = await validateDiagramTool.handler(
        { spaceName: 'Fixture', ir: { schema_version: 1, diagram_type: 'architecture' } },
        { baseUrl },
      );
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0].text);
      expect(body).toMatchObject({ error: true, status: 429, code: 429 });
      if (isBusy)
        expect(body.details).toEqual({ reason: 'diagram_renderer_busy', retryAfterSeconds: 1 });
      else expect(body.details).toBeUndefined();
      expect(body).not.toHaveProperty('headers');
      expect(JSON.stringify(body).toLowerCase()).not.toContain('retry-after');
      expect(posts).toBe(1);
    },
  );
});
