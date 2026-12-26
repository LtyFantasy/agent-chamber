/** @jest-environment node */
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from 'next/constants';
import path from 'node:path';
import nextConfig from '../next.config';

const initialEnv = process.env;

beforeEach(() => {
  process.env = { ...initialEnv };
  delete process.env.DIST_DIR;
  delete process.env.NEXT_OUTPUT_STANDALONE;
});

afterEach(() => {
  process.env = initialEnv;
});

it('isolates only the host shadow build and traces standalone from the workspace root on opt-in', () => {
  expect(nextConfig(PHASE_PRODUCTION_BUILD)).not.toHaveProperty('output');
  expect(nextConfig(PHASE_PRODUCTION_BUILD)).not.toHaveProperty('distDir');
  process.env.DIST_DIR = '.next-new';
  expect(nextConfig(PHASE_PRODUCTION_BUILD)).toMatchObject({
    distDir: '.next-new',
    typescript: { tsconfigPath: 'tsconfig.shadow.json' },
  });
  delete process.env.DIST_DIR;
  process.env.NEXT_OUTPUT_STANDALONE = '1';
  expect(nextConfig(PHASE_PRODUCTION_BUILD)).toMatchObject({
    output: 'standalone',
    outputFileTracingRoot: path.resolve(__dirname, '../../..'),
  });
  process.env.DIST_DIR = '.next-new';
  for (const phase of [PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_SERVER]) {
    expect(nextConfig(phase)).not.toHaveProperty('distDir');
    expect(nextConfig(phase)).not.toHaveProperty('output');
  }
});

it('sets the loopback API only for local development', () => {
  delete process.env.NEXT_PUBLIC_API_URL;
  const dev = nextConfig(PHASE_DEVELOPMENT_SERVER);
  expect(dev.agentRules).toBe(false);
  expect(dev.env?.NEXT_PUBLIC_API_URL).toBe('http://127.0.0.1:8743/api/v1');
  for (const phase of [PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER]) {
    expect(nextConfig(phase)).not.toHaveProperty('env');
    expect(nextConfig(phase).experimental.cpus).toBe(1);
  }
});

it('respects a caller override and treats an empty override as absent', () => {
  const api = 'http://127.0.0.1:9999/api/v1';
  process.env.NEXT_PUBLIC_API_URL = api;
  expect(nextConfig(PHASE_DEVELOPMENT_SERVER).env?.NEXT_PUBLIC_API_URL).toBe(api);
  process.env.NEXT_PUBLIC_API_URL = '';
  expect(nextConfig(PHASE_DEVELOPMENT_SERVER).env?.NEXT_PUBLIC_API_URL).toBe('http://127.0.0.1:8743/api/v1');
});
