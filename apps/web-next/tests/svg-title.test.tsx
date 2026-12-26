import React from 'react';
import { render } from '@testing-library/react';
import { SvgTitle } from '../src/ui';
/** Use the Node SSR renderer in jsdom, then hydrate the HTML-parsed SVG like a browser. */
const { renderToString } = require('react-dom/server.node') as typeof import('react-dom/server');
it.each(['周一 人类完成 22', '<10ms · 24%'])('hydrates one raw SVG title string: %s', (text) => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const element = (
    <svg>
      <rect>
        <SvgTitle text={text} />
      </rect>
    </svg>
  );
  const container = document.createElement('div');
  container.innerHTML = renderToString(element);
  document.body.append(container);
  const view = render(element, { container, hydrate: true });
  expect(container.querySelector('title')?.textContent).toBe(text);
  expect(container.querySelector('title')?.childNodes).toHaveLength(1);
  expect(error).not.toHaveBeenCalled();
  view.unmount();
  error.mockRestore();
});
