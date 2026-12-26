/** Both sides of the build-time gate must agree, regardless of the checkout under test. */
it.each([true, false])('aligns the Memory menu and nested routes when enabled=%s', (enabled) => {
  jest.isolateModules(() => {
    jest.doMock('@agent-chamber/shared', () => ({
      ...jest.requireActual('@agent-chamber/shared'),
      MEMORY_FEATURE_ENABLED: enabled,
    }));
    const { NAV_ITEMS } =
      require('../src/components/Shell') as typeof import('../src/components/Shell');
    const { navigationSequence } =
      require('../src/components/shell-navigation') as typeof import('../src/components/shell-navigation');
    const { default: layout } =
      require('../src/app/memory/layout') as typeof import('../src/app/memory/layout');
    expect(NAV_ITEMS.some((item) => item.href === '/memory')).toBe(enabled);
    expect(NAV_ITEMS.some((item) => item.href === '/docs')).toBe(true);
    expect(NAV_ITEMS.map((item) => item.href)).toEqual([
      '/',
      '/topics',
      '/remote',
      '/boards',
      '/docs',
      '/experiences',
      ...(enabled ? ['/memory'] : []),
      '/search',
      '/ops',
      '/logs',
      '/users',
      '/settings',
    ]);
    expect(navigationSequence('/remote')).toBe('SEQUENCE 03');
    expect(navigationSequence('/memory')).toBe(enabled ? 'SEQUENCE 07' : '');
    expect(navigationSequence('/search')).toBe(enabled ? 'SEQUENCE 08' : 'SEQUENCE 07');
    expect(navigationSequence('/users')).toBe(enabled ? 'SEQUENCE 11' : 'SEQUENCE 10');
    expect(navigationSequence('/settings')).toBe(enabled ? 'SEQUENCE 12' : 'SEQUENCE 11');
    const render = () => layout({ children: 'workbench' });
    if (enabled) expect(render()).toBe('workbench');
    else expect(render).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
  });
});
