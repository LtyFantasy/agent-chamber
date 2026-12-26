import React from 'react';
import { render, screen } from '@testing-library/react';
import { Bars, Progress, Ring, Sparkline } from '../src/ui';

it('clamps Progress and Ring values at both boundaries', () => {
  render(<><Progress value={150} label="上限进度" /><Progress value={-20} label="下限进度" /><Ring value={150} accessibleLabel="上限环" /><Ring value={-5} accessibleLabel="下限环" /></>);
  expect(screen.getByRole('progressbar', { name: '上限进度' })).toHaveAttribute('aria-valuenow', '100');
  expect(screen.getByRole('progressbar', { name: '下限进度' })).toHaveAttribute('aria-valuenow', '0');
  expect(screen.getByRole('img', { name: '上限环 100%' })).toBeInTheDocument();
  expect(screen.getByRole('img', { name: '下限环 0%' })).toBeInTheDocument();
});

it('renders Sparkline empty/single-point data with finite coordinates and no NaN/Infinity', () => {
  const empty = render(<Sparkline data={[]} label="空趋势" />);
  expect(screen.getByRole('img', { name: '空趋势：' })).toBeInTheDocument();
  expect(empty.container.querySelector('path')).toBeNull();
  expect(empty.container.innerHTML).not.toMatch(/NaN|Infinity/);
  empty.unmount();
  const single = render(<Sparkline data={[7]} label="单点趋势" />);
  const path = single.container.querySelector('path[stroke]');
  expect(path?.getAttribute('d')).toContain('60.0');
  expect(single.container.innerHTML).not.toMatch(/NaN|Infinity/);
});

it('renders no fabricated Bars or invalid values for empty data', () => {
  const view = render(<Bars data={[]} label="空柱状图" />);
  expect(screen.getByRole('img', { name: '空柱状图：' })).toBeInTheDocument();
  expect(view.container.querySelectorAll('.grow-y')).toHaveLength(0);
  expect(view.container.innerHTML).not.toMatch(/NaN|Infinity/);
});
