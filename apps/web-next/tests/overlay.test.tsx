import React, { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal, Drawer } from '../src/ui';
/** Nested lifetime and callback rerenders expose the failures that a static dialog snapshot misses. */
function Consumer() {
  const [open, setOpen] = useState(false);
  const [nested, setNested] = useState(false);
  const [n, setN] = useState(0);
  return (
    <>
      <button onClick={() => setOpen(true)}>打开档案</button>
      <Modal open={open} onClose={() => setOpen(false)} title="成员档案">
        <input aria-label="备注" value={n} onChange={() => setN(n + 1)} />
        <button onClick={() => setNested(true)}>打开任务</button>
        <Drawer open={nested} onClose={() => setNested(false)} title="任务详情">
          <button>内部操作</button>
        </Drawer>
      </Modal>
    </>
  );
}
it('names a body portal, traps Tab and restores focus after Esc or backdrop close', async () => {
  const user = userEvent.setup();
  const view = render(<Consumer />);
  const trigger = screen.getByRole('button', { name: '打开档案' });
  await user.click(trigger);
  const dialog = screen.getByRole('dialog', { name: '成员档案' });
  expect(document.body.contains(dialog)).toBe(true);
  expect(view.container.contains(dialog)).toBe(false);
  expect(dialog).toHaveAttribute('aria-modal', 'true');
  expect(document.body.style.overflow).toBe('hidden');
  const first = within(dialog).getByRole('button', { name: '关闭对话框' });
  expect(first).toHaveFocus();
  await user.tab({ shift: true });
  expect(within(dialog).getByRole('button', { name: '打开任务' })).toHaveFocus();
  await user.tab();
  expect(first).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
  expect(document.body.style.overflow).toBe('');
  await user.click(trigger);
  fireEvent.click(screen.getByTestId('overlay-backdrop'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
});
it('preserves focus on inline callback rerender and releases only the top nested layer', async () => {
  const user = userEvent.setup();
  render(<Consumer />);
  await user.click(screen.getByRole('button', { name: '打开档案' }));
  const field = screen.getByRole('textbox', { name: '备注' });
  field.focus();
  fireEvent.change(field, { target: { value: '1' } });
  expect(field).toHaveFocus();
  const taskTrigger = screen.getByRole('button', { name: '打开任务' });
  await user.click(taskTrigger);
  expect(screen.getAllByRole('dialog')).toHaveLength(2);
  expect(
    within(screen.getByRole('dialog', { name: '任务详情' })).getByRole('button', {
      name: '关闭对话框',
    }),
  ).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '任务详情' })).toBeNull();
  expect(screen.getByRole('dialog', { name: '成员档案' })).toBeInTheDocument();
  expect(document.body.style.overflow).toBe('hidden');
  expect(taskTrigger).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(document.body.style.overflow).toBe('');
});

it('excludes negative tabindex, hidden and disabled controls from the focus loop', async () => {
  const user = userEvent.setup();
  render(
    <Modal open onClose={() => {}} title="焦点边界">
      <button tabIndex={-1}>负 tabindex</button>
      <input type="hidden" />
      <div style={{ display: 'none' }}>
        <button>隐藏祖先</button>
      </div>
      <button style={{ visibility: 'hidden' }}>不可见</button>
      <button disabled>禁用</button>
      <input tabIndex={-1} aria-label="负输入" />
      <button>最后操作</button>
    </Modal>,
  );
  const first = screen.getByRole('button', { name: '关闭对话框' });
  expect(first).toHaveFocus();
  await user.tab({ shift: true });
  expect(screen.getByRole('button', { name: '最后操作' })).toHaveFocus();
  await user.tab();
  expect(first).toHaveFocus();
});

it('captures the external trigger before commit-time autoFocus and restores it after close', async () => {
  const user = userEvent.setup();
  function AutoFocusConsumer() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>新建任务</button>
        <Modal open={open} onClose={() => setOpen(false)} title="创建任务">
          <input autoFocus aria-label="任务标题" />
          <button>提交</button>
        </Modal>
      </>
    );
  }
  render(<AutoFocusConsumer />);
  const trigger = screen.getByRole('button', { name: '新建任务' });
  await user.click(trigger);
  expect(screen.getByRole('textbox', { name: '任务标题' })).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
});


it('registers no global keyboard/focus listeners while closed', () => {
  const add = jest.spyOn(document, 'addEventListener');
  render(<Modal open={false} onClose={() => {}} title="关闭状态"><button>内容</button></Modal>);
  expect(add).not.toHaveBeenCalledWith('keydown', expect.any(Function), true);
  expect(add).not.toHaveBeenCalledWith('focusin', expect.any(Function));
  expect(document.body.style.overflow).toBe('');
  add.mockRestore();
});

it('uses the lighter backdrop for an opted-in Drawer and keeps its dismiss action', () => {
  const close = jest.fn();
  render(<Drawer open onClose={close} title="任务详情" backdrop="context">任务说明</Drawer>);
  const backdrop = screen.getByTestId('overlay-backdrop');
  expect(backdrop).toHaveClass('bg-bg/55');
  expect(backdrop).not.toHaveClass('backdrop-blur-sm');
  fireEvent.click(backdrop);
  expect(close).toHaveBeenCalledTimes(1);
});
