import { render, screen, waitFor } from '@testing-library/react';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { httpReadBlob } from '../src/lib/http';
import { experienceId } from './experience-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => ({
  status: 'authenticated', user: { id: 'reader' }, getAccessToken: () => 'token', refreshAccessToken: jest.fn(),
}) }));
jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpReadBlob: jest.fn() }));
const readBlob = jest.mocked(httpReadBlob);

it('blocks third-party image beacons by default while keeping platform attachments readable', async () => {
  readBlob.mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: jest.fn(() => 'blob:experience-image') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: jest.fn() });
  const content = [
    '[外部参考](https://example.com/spec)', '',
    '[危险脚本](javascript:alert(1))', '',
    '[危险数据](data:text/html,unsafe)', '',
    '<img src=x onerror=alert(1)>', '',
    '![外部信标](https://example.com/beacon.png)', '',
    '![协议相对信标](//example.com/beacon.png)', '',
    `![鉴权附件](/api/v1/attachments/${experienceId}/content)`, '',
    '| A | B |\n| --- | --- |\n| 1 | 2 |', '',
    '```ts\nconst verified = true;\n```',
  ].join('\n');
  render(<MarkdownContent content={content} />);
  const external = screen.getByRole('link', { name: '外部参考' });
  expect(external).toHaveAttribute('target', '_blank');
  expect(external).toHaveAttribute('rel', 'noopener noreferrer');
  expect(external).not.toHaveAttribute('node');
  expect(screen.getByText('危险脚本').closest('a')).toBeNull();
  expect(screen.getByText('危险数据').closest('a')).toBeNull();
  expect(document.querySelector('img[src="x"]')).toBeNull();
  expect(document.querySelector('img[src="https://example.com/beacon.png"]')).toBeNull();
  expect(document.querySelector('img[src="//example.com/beacon.png"]')).toBeNull();
  expect(screen.getByText('外部图片已阻止 · 外部信标')).toBeInTheDocument();
  expect(screen.getByText('外部图片已阻止 · 协议相对信标')).toBeInTheDocument();
  expect(screen.getByRole('region', { name: '表格' })).toHaveAttribute('tabindex', '0');
  expect(screen.getByRole('region', { name: '代码块' })).toHaveAttribute('tabindex', '0');
  expect(await screen.findByRole('img', { name: '鉴权附件' })).toHaveAttribute('src', 'blob:experience-image');
  await waitFor(() => expect(readBlob).toHaveBeenCalledWith(expect.objectContaining({ path: `/attachments/${experienceId}/content`, accessToken: 'token' })));
});
