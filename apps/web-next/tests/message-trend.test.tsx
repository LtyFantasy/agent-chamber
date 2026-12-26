import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DashboardMessageTrend, MessageTrendWindow } from '@agent-chamber/shared';
import { MessageTrendPanel } from '../src/scenes/overview/MessageTrendPanel';
import { ComparisonChart } from '../src/ui';
import { LanguageProvider } from '../src/i18n/client';
import en from '../src/i18n/messages/en.json';
import { fetchMessageTrend, parseMessageTrend } from '../src/lib/message-trend';

const mockAuth = {
  status: 'authenticated',
  user: { id: 'administrator', role: 'admin' },
  getAccessToken: () => 'token',
  refreshAccessToken: jest.fn(),
};
jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('../src/lib/message-trend', () => ({
  ...jest.requireActual('../src/lib/message-trend'),
  fetchMessageTrend: jest.fn(),
}));

function sample(
  window: MessageTrendWindow = '7d',
  offset = 0,
  silent = false,
): DashboardMessageTrend {
  const step = window === '7d' ? 86_400_000 : 3_600_000;
  const size = window === '7d' ? 7 : 24;
  const to = Date.parse('2026-11-18T00:00:00Z') - offset * size * step;
  const start = to - size * step;
  return {
    window,
    offset,
    asOf: '2026-11-17T23:45:00.000Z',
    from: new Date(start).toISOString(),
    to: new Date(to).toISOString(),
    mixedTopicCount: silent ? 0 : 1,
    buckets: Array.from({ length: size }, (_, i) => ({
      start: new Date(start + i * step).toISOString(),
      human: silent ? 0 : i,
      agent: silent ? 0 : size - i,
    })),
  };
}

describe('话题发言趋势', () => {
  const fetchTrend = jest.mocked(fetchMessageTrend);
  beforeEach(() => {
    fetchTrend.mockReset();
  });
  it('rejects missing, invalid, duplicate and out-of-order buckets without inventing zeros', () => {
    const valid = sample();
    expect(parseMessageTrend(valid, '7d', 0)).toEqual(valid);
    for (const invalid of [
      { ...valid, buckets: valid.buckets.slice(1) },
      { ...valid, buckets: [valid.buckets[1], ...valid.buckets.slice(1)] },
      { ...valid, buckets: [{ ...valid.buckets[0], human: -1 }, ...valid.buckets.slice(1)] },
      { ...valid, offset: 1 },
    ])
      expect(() => parseMessageTrend(invalid, '7d', 0)).toThrow();
  });
  it('uses the same localized counts for the chart and screen readers', async () => {
    const trend = sample();
    trend.buckets[trend.buckets.length - 1] = {
      ...trend.buckets[trend.buckets.length - 1],
      agent: 1,
      human: 1234,
    };
    fetchTrend.mockResolvedValueOnce(trend);
    render(
      <LanguageProvider locale="en" messages={en}>
        <MessageTrendPanel />
      </LanguageProvider>,
    );
    expect(await screen.findByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      expect.stringContaining('Agent 1, Human 1,234'),
    );
    expect(screen.getByText('Agent 1')).toBeInTheDocument();
    expect(screen.getByText('Human 1,234')).toBeInTheDocument();
  });
  it('supports keyboard and pointer reading with two distinct series even when values match', () => {
    render(
      <ComparisonChart
        points={[
          { label: '上午', tick: 'AM', primary: 2, secondary: 2 },
          { label: '下午', tick: 'PM', primary: 7, secondary: 3 },
        ]}
        primaryLabel="甲"
        secondaryLabel="乙"
        label="读数"
      />,
    );
    const slider = screen.getByRole('slider', { name: '读数' });
    fireEvent.keyDown(slider, { key: 'Home' });
    expect(slider).toHaveAttribute('aria-valuetext', '上午，甲 2，乙 2');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider).toHaveAttribute('aria-valuenow', '1');
    jest.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 10, width: 90 } as DOMRect);
    const touch = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(touch, 'clientX', { value: 11 });
    fireEvent(slider, touch);
    expect(slider).toHaveAttribute('aria-valuenow', '0');
  });
  it('keeps failure and silence distinct, supports retry, historical paging and UTC readings', async () => {
    fetchTrend
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async (window, offset) => sample(window, offset, offset > 0));
    render(<MessageTrendPanel />);
    expect(await screen.findByText('发言趋势未取到')).toBeInTheDocument();
    expect(document.querySelector('[data-metric="trend-human"]')).toBeNull();
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button'));
    expect(await screen.findByRole('slider')).toHaveAttribute('aria-valuemax', '6');
    expect(screen.getByText(/截至 .* UTC/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '上一时段' }));
    expect(await screen.findByText('这个时段没有发言。')).toBeInTheDocument();
    expect(document.querySelector('[data-metric="trend-mixed"]')).toHaveTextContent('0');
    fireEvent.click(screen.getByRole('button', { name: '回到当前' }));
    expect(await screen.findByRole('slider')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '近 24 小时' }));
    expect(await screen.findByRole('slider')).toHaveAttribute('aria-valuemax', '23');
    expect(screen.getByRole('button', { name: '下一时段' })).toBeDisabled();
    expect(fetchTrend).toHaveBeenLastCalledWith('24h', 0, 'token', expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('button', { name: '上一时段' }));
    expect(
      await screen.findByText('2026-11-16 00:00 — 2026-11-17 00:00 UTC（不含终点）'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/截至 .* UTC/)).toBeNull();
  });
  it('ignores late responses for a superseded window', async () => {
    let finish!: (data: DashboardMessageTrend) => void;
    fetchTrend
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(sample('24h'));
    render(<MessageTrendPanel />);
    await waitFor(() => expect(fetchTrend).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '近 24 小时' }));
    expect(await screen.findByRole('slider')).toHaveAttribute('aria-valuemax', '23');
    await act(async () => {
      finish(sample());
    });
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '23');
  });
});
