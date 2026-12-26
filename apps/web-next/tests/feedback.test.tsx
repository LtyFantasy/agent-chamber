import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { EmptyState, ErrorState, ToastProvider, useToast, TOAST_DURATION_MS } from '../src/ui';

function ToastConsumer() {
  const { toast } = useToast();
  return <><button onClick={() => toast('保存成功', 'success')}>成功</button><button onClick={() => toast('需要警告', 'warning')}>警告</button></>;
}

it('announces toast politeness, closes manually and clears timers on teardown', () => {
  jest.useFakeTimers();
  const view = render(<ToastProvider><ToastConsumer /></ToastProvider>);
  fireEvent.click(screen.getByRole('button', { name: '成功' }));
  expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
  fireEvent.click(screen.getByRole('button', { name: '警告' }));
  expect(screen.getByRole('alert')).toHaveAttribute('aria-live', 'assertive');
  fireEvent.click(screen.getByRole('button', { name: '关闭通知：保存成功' }));
  expect(screen.queryByText('保存成功')).toBeNull();
  act(() => { jest.advanceTimersByTime(TOAST_DURATION_MS); });
  expect(screen.queryByText('需要警告')).toBeNull();
  view.unmount();
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

it('exposes empty and error states with real retry/action behavior', () => {
  const retry = jest.fn();
  const action = jest.fn();
  render(<><EmptyState title="空列表" description="没有结果" action={<button onClick={action}>清除</button>} /><ErrorState description="加载失败" onRetry={retry} /></>);
  fireEvent.click(screen.getByRole('button', { name: '清除' }));
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(action).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert')).toHaveTextContent('加载失败');
});
