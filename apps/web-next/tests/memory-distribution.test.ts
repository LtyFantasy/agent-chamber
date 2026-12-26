/** Both sides of the build-time gate must agree, regardless of the checkout under test. */
it.each([true, false])('aligns the Memory menu and nested routes when enabled=%s', (enabled) => {
  jest.isolateModules(() => {
    jest.doMock('@agent-chamber/shared', () => ({
      ...jest.requireActual('@agent-chamber/shared'),
      MEMORY_FEATURE_ENABLED: enabled,
    }));
    const { NAV_ITEMS } =
      require('../src/components/Shell') as typeof import('../src/components/Shell');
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
    const keys = NAV_ITEMS.map((item) => item.labelKey);
    expect(keys).toEqual([
      'nav.overview',
      'nav.chat',
      'nav.remoteSessions',
      'nav.boards',
      'nav.documents',
      'nav.experiences',
      ...(enabled ? ['nav.memory'] : []),
      'nav.search',
      'nav.monitoring',
      'nav.activityLog',
      'nav.users',
      'nav.settings',
    ]);
    const render = () => layout({ children: 'workbench' });
    if (enabled) expect(render()).toBe('workbench');
    else expect(render).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
  });
});
