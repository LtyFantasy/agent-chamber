import '@testing-library/jest-dom';
import { bindBrowserUi, createUi } from '../src/i18n/format';
import chinese from '../src/i18n/messages/zh-CN.json';

// Existing component tests run without the app layout. Match their explicit Chinese UI expectations.
const initialUi = createUi('zh-CN', chinese);
bindBrowserUi(initialUi);
beforeEach(() => bindBrowserUi(initialUi));

/** Browser feature doubles are controllable per test; RAF never free-runs inside Jest. */
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: jest.fn().mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() })),
  });
  Object.defineProperty(window, 'requestAnimationFrame', { writable: true, value: jest.fn(() => 1) });
  Object.defineProperty(window, 'cancelAnimationFrame', { writable: true, value: jest.fn() });
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve(), check: jest.fn(() => true) } });
  global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  global.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
}
