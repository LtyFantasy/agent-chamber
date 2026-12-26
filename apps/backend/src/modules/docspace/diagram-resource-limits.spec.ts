/** Startup-only configuration: malformed values must never disable protective defaults. */
describe('Diagram protective startup limits', () => {
  const names = [
    'DIAGRAM_VALIDATE_IP_LIMIT',
    'DIAGRAM_VALIDATE_ACTOR_LIMIT',
    'DIAGRAM_RENDER_MAX_CONCURRENCY',
  ];
  const original = names.map((name) => process.env[name]);
  afterEach(() =>
    names.forEach((name, index) => {
      if (original[index] === undefined) delete process.env[name];
      else process.env[name] = original[index];
    }),
  );

  /** Reload as a fresh process would; do not imply imported constants update at runtime. */
  function boot() {
    let result!: typeof import('./diagram-resource-limits');
    jest.isolateModules(() => {
      result = require('./diagram-resource-limits');
    });
    return result;
  }

  it.each([
    undefined,
    '',
    '0',
    '-1',
    'NaN',
    'Infinity',
    '1.5',
    '3x',
    '1e2',
    ' 2 ',
    '0x10',
    '9007199254740992',
  ])('invalid/missing env %j preserves default 120/30/2', (raw) => {
    names.forEach((name) => {
      if (raw === undefined) delete process.env[name];
      else process.env[name] = raw;
    });
    expect(boot()).toMatchObject({
      DIAGRAM_VALIDATE_IP_LIMIT: 120,
      DIAGRAM_VALIDATE_ACTOR_LIMIT: 30,
      DIAGRAM_RENDER_MAX_CONCURRENCY: 2,
      DIAGRAM_VALIDATE_TTL_MS: 60_000,
    });
  });

  it('positive integer overrides are read once with fixed TTL', () => {
    names.forEach((name, index) => {
      process.env[name] = String(index + 5);
    });
    const configured = boot();
    names.forEach((name) => {
      process.env[name] = '100';
    });
    expect(configured).toMatchObject({
      DIAGRAM_VALIDATE_IP_LIMIT: 5,
      DIAGRAM_VALIDATE_ACTOR_LIMIT: 6,
      DIAGRAM_RENDER_MAX_CONCURRENCY: 7,
      DIAGRAM_VALIDATE_TTL_MS: 60_000,
    });
  });
});
