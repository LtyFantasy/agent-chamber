import React, { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button, Field, Input, Textarea, Select, Toggle, Tabs, FilterGroup, PageHeader } from '../src/ui';

it('keeps the heading focusable and independent of navigation, metadata and custom actions', async () => {
  const user = userEvent.setup();
  const ref = React.createRef<HTMLHeadingElement>();
  const refresh = jest.fn();
  const { rerender } = render(
    <PageHeader
      ref={ref}
      left={<a href="/docs">返回</a>}
      title={<a href="/docs/one">文档空间</a>}
      description="workspace/guide.md"
      right={<><Button onClick={refresh}>刷新</Button><Button disabled>新建</Button></>}
    />,
  );
  const heading = screen.getByRole('heading', { level: 1, name: '文档空间' });
  expect(within(heading).getByRole('link')).toHaveAttribute('href', '/docs/one');
  expect(screen.getByText('workspace/guide.md')).toBeVisible();
  expect(screen.getByRole('link', { name: '返回' })).toHaveAttribute('href', '/docs');
  await user.click(screen.getByRole('button', { name: '刷新' }));
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: '新建' })).toBeDisabled();
  ref.current?.focus();
  expect(heading).toHaveFocus();
  rerender(<PageHeader title="数据总览" />);
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('数据总览');
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
});

/** Consumer state verifies controlled behavior, names and native semantics. */
it('associates Field labels, hints and errors with Input/Textarea/Select', async () => {
  const user = userEvent.setup();
  render(<>
    <Field label="名称" hint="公开名称" error="名称必填"><Input value="" readOnly /></Field>
    <Field label="备注"><Textarea defaultValue="内容" /></Field>
    <Field label="角色"><Select defaultValue="agent"><option value="agent">Agent</option><option value="human">人类</option></Select></Field>
  </>);
  const input = screen.getByRole('textbox', { name: '名称' });
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(input).toHaveAccessibleDescription('公开名称 名称必填');
  expect(input).toHaveClass('max-sm:min-h-11');
  const textarea = screen.getByRole('textbox', { name: '备注' });
  expect(textarea).toHaveValue('内容');
  expect(textarea).toHaveClass('min-h-24');
  expect(textarea).not.toHaveClass('max-sm:min-h-11');
  const select = screen.getByRole('combobox', { name: '角色' });
  await user.selectOptions(select, 'human');
  expect(select).toHaveValue('human');
  expect(select).toHaveClass('max-sm:min-h-11');
});

it('keeps switches controlled and disabled/loading actions inert', async () => {
  const user = userEvent.setup();
  const action = jest.fn();
  function Consumer() {
    const [checked, setChecked] = useState(false);
    return <><Toggle label="音效" checked={checked} onChange={setChecked} /><Button loading loadingLabel="正在发送" onClick={action}>发送</Button><Button disabled onClick={action}>删除</Button></>;
  }
  render(<Consumer />);
  await user.click(screen.getByRole('switch', { name: '音效' }));
  expect(screen.getByRole('switch')).toBeChecked();
  await user.click(screen.getByRole('button', { name: '正在发送' }));
  await user.click(screen.getByRole('button', { name: '删除' }));
  expect(action).not.toHaveBeenCalled();
});

it('keeps a trailing input action keyboard accessible and renders semantic eye icons', async () => {
  const user = userEvent.setup();
  render(<Field label="访问密码"><Input type="password" defaultValue="secret" trailing={<Button size="sm" aria-label="显示访问密码">显示</Button>} /></Field>);
  await user.click(screen.getByRole('button', { name: '显示访问密码' }));
  expect(screen.getByLabelText('访问密码')).toHaveAttribute('type', 'password');
});

it('paints functional text with the readable helper roles and keeps disabled/loading honest', () => {
  render(<>
    <Button variant="primary">确认</Button>
    <Button disabled>删除</Button>
    <Button loading loadingLabel="正在发送">发送</Button>
    <Field label="名称" hint="公开名称"><Input value="" readOnly /></Field>
    <Tabs value="a" onChange={() => {}} items={[{ id: 'a', label: '实时', content: '实时数据' }, { id: 'b', label: '历史', content: '历史数据' }]} />
  </>);
  const primary = screen.getByRole('button', { name: '确认' });
  // The primary label rides the teal fill as on-teal, never the 2.13:1 white.
  expect(primary.firstElementChild).toHaveClass('text-on-teal');
  expect(primary.firstElementChild).not.toHaveClass('text-pure-white');
  expect(primary).not.toHaveClass('opacity-65');
  // A truly unavailable action fades; loading keeps its live status text at full contrast.
  expect(screen.getByRole('button', { name: '删除' })).toHaveClass('opacity-65');
  expect(screen.getByRole('button', { name: '正在发送' })).not.toHaveClass('opacity-65');
  expect(screen.getByText('公开名称')).toHaveClass('text-mute-strong');
  expect(screen.getByRole('tab', { name: '实时' })).toHaveClass('text-ink');
  expect(screen.getByRole('tab', { name: '历史' })).toHaveClass('text-mute-strong');
});

it('provides roving tabs with associated panels and keeps filters a button group', () => {
  function Consumer() {
    const [tab, setTab] = useState('a');
    return <><Tabs value={tab} onChange={setTab} items={[{ id: 'a', label: '实时', content: '实时数据' }, { id: 'b', label: '历史', content: '历史数据' }, { id: 'c', label: '预测', content: '预测数据' }]} /><FilterGroup items={[{ id: 'a', label: '全部' }, { id: 'b', label: '在线' }]} value={tab} onChange={setTab} label="筛选成员" /></>;
  }
  render(<Consumer />);
  const tabs = screen.getAllByRole('tab');
  expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
  tabs[0].focus();
  fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
  expect(tabs[1]).toHaveFocus();
  expect(tabs[1]).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel')).toHaveTextContent('历史数据');
  fireEvent.keyDown(tabs[1], { key: 'End' });
  expect(tabs[2]).toHaveFocus();
  fireEvent.keyDown(tabs[2], { key: 'Home' });
  expect(tabs[0]).toHaveFocus();
  const filters = screen.getByRole('group', { name: '筛选成员' });
  expect(within(filters).queryByRole('tab')).toBeNull();
  expect(within(filters).getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');
});
