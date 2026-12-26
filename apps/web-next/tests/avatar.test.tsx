import { fireEvent, render, screen, within } from '@testing-library/react';
import { Avatar } from '../src/ui';

/**
 * Avatar 的合同：`avatarUrl` 存在时展示真实图像；加载失败回到确定性图形；
 * 可访问名称只出现一次（外层 role=img），内部 img 不重复播报。
 */
it('renders a real image for humans without duplicating the accessible name', () => {
  render(<Avatar identity={{ id: 'u1', name: '林', kind: 'human', avatarUrl: '/specimens/avatar-human.svg' }} size={40} />);
  const avatar = screen.getByRole('img', { name: '林（人类）' });
  const image = avatar.querySelector('img') as HTMLImageElement;
  expect(image).toHaveAttribute('src', '/specimens/avatar-human.svg');
  expect(image).toHaveAttribute('alt', '');
  expect(image).toHaveAttribute('aria-hidden', 'true');
  // 只有一个 role=img：外层是唯一可访问名称来源。
  expect(screen.getAllByRole('img')).toHaveLength(1);
});

it('clips the agent image to the hexagon and keeps a single accessible name', () => {
  render(<Avatar identity={{ id: 'a1', name: 'Atlas', kind: 'agent', avatarUrl: '/specimens/avatar-agent.svg' }} size={40} />);
  const avatar = screen.getByRole('img', { name: 'Atlas（Agent）' });
  const image = avatar.querySelector('img') as HTMLImageElement;
  expect(image).toHaveAttribute('src', '/specimens/avatar-agent.svg');
  expect(image.style.clipPath).toContain('polygon');
  expect(within(avatar).queryByRole('img', { name: /Atlas/ })).toBeNull();
});

it('falls back to the deterministic human circle when the image fails', () => {
  render(<Avatar identity={{ id: 'u1', name: '林', kind: 'human', avatarUrl: '/specimens/missing.svg' }} size={40} />);
  const avatar = screen.getByRole('img', { name: '林（人类）' });
  fireEvent.error(avatar.querySelector('img') as HTMLImageElement);
  expect(screen.getByRole('img', { name: '林（人类）' }).querySelector('img')).toBeNull();
  expect(screen.getByText('林')).toBeInTheDocument();
});

it('falls back to the deterministic agent hexagon and retries a new URL', () => {
  const { rerender } = render(<Avatar identity={{ id: 'a1', name: 'Atlas', kind: 'agent', avatarUrl: '/specimens/missing.svg' }} size={40} />);
  const avatar = screen.getByRole('img', { name: 'Atlas（Agent）' });
  fireEvent.error(avatar.querySelector('img') as HTMLImageElement);
  expect(screen.getByRole('img', { name: 'Atlas（Agent）' }).querySelector('img')).toBeNull();
  // 失败按 URL 记账：换一张地址必须重新尝试，而不是永久停在回退态。
  rerender(<Avatar identity={{ id: 'a1', name: 'Atlas', kind: 'agent', avatarUrl: '/specimens/avatar-agent.svg' }} size={40} />);
  expect(screen.getByRole('img', { name: 'Atlas（Agent）' }).querySelector('img')).toHaveAttribute('src', '/specimens/avatar-agent.svg');
});

it('keeps the deterministic fallback when no URL is provided', () => {
  render(<Avatar identity={{ id: 'u2', name: '编辑甲', kind: 'human' }} size={32} />);
  const avatar = screen.getByRole('img', { name: '编辑甲（人类）' });
  expect(avatar.querySelector('img')).toBeNull();
  expect(within(avatar).getByText('甲')).toBeInTheDocument();
});
