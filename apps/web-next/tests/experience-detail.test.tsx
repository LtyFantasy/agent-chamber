import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpError, httpRequest } from '../src/lib/http';
import ExperienceDetailScene from '../src/scenes/experiences/ExperienceDetailScene';
import { creatorId, emptyJudgment, experienceDetail, experienceId } from './experience-fixtures';
import { deferred } from './auth-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));
const request = jest.mocked(httpRequest);
const mockPush = jest.fn();
const mockAuth = {
  status: 'authenticated',
  user: { id: 'reader', role: 'editor' },
  getAccessToken: () => 'token',
  refreshAccessToken: jest.fn(),
};
const scrollCalls: { target: Element; options?: ScrollIntoViewOptions }[] = [];

const detailPath = `/experiences/${experienceId}`;
const agentPath = `/agents/${creatorId}`;

function mockDetail(
  detail = experienceDetail(),
  options: { owner?: unknown; ownerError?: HttpError } = {},
) {
  request.mockImplementation(async ({ path, method = 'GET' }) => {
    if (path === detailPath && method === 'GET') return detail;
    if (path === agentPath) {
      if (options.ownerError) throw options.ownerError;
      return options.owner ?? { id: creatorId, ownerId: 'someone-else' };
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
}
function renderDetail() {
  return render(
    <ExperienceDetailScene id={experienceId} returnTo="/experiences?quality=unverified" />,
  );
}
async function shown() {
  return screen.findByRole('article', { name: /正文/ });
}
async function openReview() {
  fireEvent.click(await screen.findByRole('button', { name: /进行人工终审|修改终审结论/ }));
  return screen.getByTestId('experience-review-panel');
}
function reviewTrigger() {
  return screen.getByRole('button', { name: /进行人工终审|修改终审结论/ });
}

beforeEach(() => {
  request.mockReset();
  mockPush.mockReset();
  mockAuth.user = { id: 'reader', role: 'editor' };
  mockAuth.refreshAccessToken.mockReset();
  scrollCalls.length = 0;
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: jest.fn(function (this: Element, options?: ScrollIntoViewOptions) {
      scrollCalls.push({ target: this, options });
    }),
  });
});

it('keeps the three counts only in the header and reuses the key only for a failed logical retry', async () => {
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'GET' && path === detailPath) return experienceDetail();
    if (method === 'GET' && path === agentPath) return { id: creatorId, ownerId: 'other' };
    if (method === 'POST')
      return {
        experienceId,
        outcome: 'helped',
        helpedCount: 8,
        notHelpfulCount: 2,
        distinctHelpedCount: 5,
      };
    throw new Error(path);
  });
  renderDetail();
  await shown();
  const section = screen.getByTestId('experience-feedback-section');
  expect(screen.getAllByText('有效 2 · 无效 1 · 独立有效 2')).toHaveLength(1);
  expect(within(section).queryByText(/有效 2 · 无效 1/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await screen.findByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 8 · 无效 2 · 独立有效 5',
  );
  expect(within(section).getByTestId('experience-feedback-notice')).toHaveTextContent(
    '已记录：应用有效',
  );
  expect(within(section).queryByText(/有效 8 · 无效 2/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'false');
  const first = request.mock.calls.map(([call]) => call).find((call) => call.method === 'POST');
  expect(first?.body).toMatchObject({ outcome: 'helped', clientRequestId: expect.any(String) });

  request.mockRejectedValueOnce(new HttpError('network', '反馈网络失败'));
  fireEvent.click(screen.getByRole('button', { name: '应用无效' }));
  expect(await within(section).findByRole('alert')).toHaveTextContent('反馈网络失败');
  const failed = request.mock.calls
    .map(([call]) => call)
    .filter((call) => call.method === 'POST')
    .at(-1);
  request.mockResolvedValueOnce({
    experienceId,
    outcome: 'not_helpful',
    helpedCount: 7,
    notHelpfulCount: 3,
    distinctHelpedCount: 4,
  });
  fireEvent.click(within(section).getByRole('button', { name: '重试本次反馈' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 7 · 无效 3 · 独立有效 4',
    ),
  );
  const retried = request.mock.calls
    .map(([call]) => call)
    .filter((call) => call.method === 'POST')
    .at(-1);
  expect(retried?.body).toEqual(failed?.body);

  request.mockRejectedValueOnce(new HttpError('http', 'terminal', 409, 9001));
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await within(section).findByRole('alert')).toHaveTextContent('反馈操作已暂停');
  // The last confirmed overlay (not_helpful, 7/3/4) is kept; the old entry (2/1/2) must not return.
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 7 · 无效 3 · 独立有效 4',
  );
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
  expect(screen.getByTestId('experience-feedback-terminal-lock')).toHaveTextContent(
    '待重新读取确认',
  );
  expect(within(section).queryByText(/已记录：应用/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(request.mock.calls.filter(([call]) => call.method === 'DELETE')).toHaveLength(0);
});

it('keeps counts unchanged and disables both toggles on a terminal 409', async () => {
  mockDetail();
  renderDetail();
  await shown();
  request.mockRejectedValueOnce(new HttpError('http', 'expired', 409, 9001));
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('反馈操作已暂停');
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 2 · 无效 1 · 独立有效 2',
  );
  expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
});

it.each([
  ['helped', 'true', 'false'],
  ['not_helpful', 'false', 'true'],
  [null, 'false', 'false'],
] as const)(
  'restores the server viewerFeedbackOutcome %s as the initial selection',
  async (outcome, helped, notHelpful) => {
    mockDetail(experienceDetail({ viewerFeedbackOutcome: outcome }));
    renderDetail();
    await shown();
    expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute(
      'aria-pressed',
      helped,
    );
    expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute(
      'aria-pressed',
      notHelpful,
    );
  },
);

it('posts a re-judgement with a new key when the reader selects the other outcome', async () => {
  const bodies: { outcome: string; clientRequestId: string }[] = [];
  request.mockImplementation(async ({ path, method, body }) => {
    if (method === 'GET' && path === detailPath)
      return experienceDetail({
        viewerFeedbackOutcome: 'helped',
        helpedCount: 3,
        notHelpfulCount: 1,
        distinctHelpedCount: 2,
      });
    if (method === 'GET' && path === agentPath) return { id: creatorId, ownerId: 'other' };
    if (method === 'POST') {
      bodies.push(body as { outcome: string; clientRequestId: string });
      return {
        experienceId,
        outcome: 'not_helpful',
        helpedCount: 2,
        notHelpfulCount: 2,
        distinctHelpedCount: 2,
      };
    }
    throw new Error(path);
  });
  renderDetail();
  await shown();
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: '应用无效' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 2 · 无效 2 · 独立有效 2',
    ),
  );
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ outcome: 'not_helpful', clientRequestId: expect.any(String) });
});

it('uses distinct keys for two successive POST changes', async () => {
  const bodies: { outcome: string; clientRequestId: string }[] = [];
  request.mockImplementation(async ({ path, method, body }) => {
    if (method === 'GET' && path === detailPath)
      return experienceDetail({ viewerFeedbackOutcome: null });
    if (method === 'GET' && path === agentPath) return { id: creatorId, ownerId: 'other' };
    if (method === 'POST') {
      const sent = body as { outcome: string; clientRequestId: string };
      bodies.push(sent);
      return sent.outcome === 'helped'
        ? {
            experienceId,
            outcome: 'helped',
            helpedCount: 3,
            notHelpfulCount: 1,
            distinctHelpedCount: 2,
          }
        : {
            experienceId,
            outcome: 'not_helpful',
            helpedCount: 2,
            notHelpfulCount: 2,
            distinctHelpedCount: 2,
          };
    }
    throw new Error(path);
  });
  renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: '应用无效' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  );
  expect(bodies.map((body) => body.outcome)).toEqual(['helped', 'not_helpful']);
  expect(bodies[0].clientRequestId).not.toBe(bodies[1].clientRequestId);
});

it('withdraws the current selection by clicking it again and uses the withdrawal receipt counts', async () => {
  mockDetail(
    experienceDetail({
      viewerFeedbackOutcome: 'helped',
      helpedCount: 3,
      notHelpfulCount: 1,
      distinctHelpedCount: 2,
    }),
  );
  renderDetail();
  await shown();
  request.mockResolvedValueOnce({
    experienceId,
    outcome: null,
    helpedCount: 2,
    notHelpfulCount: 1,
    distinctHelpedCount: 2,
  });
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 2 · 无效 1 · 独立有效 2',
    ),
  );
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByTestId('experience-feedback-notice')).toHaveTextContent('已撤销应用反馈');
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ method: 'DELETE', path: `${detailPath}/feedback` }),
  );
  expect(request.mock.calls.some(([call]) => call.method === 'POST')).toBe(false);
});

it('keeps the selection and real counts on a failed withdrawal, then accepts an idempotent repeated withdrawal', async () => {
  mockDetail(
    experienceDetail({
      viewerFeedbackOutcome: 'helped',
      helpedCount: 3,
      notHelpfulCount: 1,
      distinctHelpedCount: 2,
    }),
  );
  renderDetail();
  await shown();
  request.mockRejectedValueOnce(new HttpError('network', '撤销网络失败'));
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  const section = screen.getByTestId('experience-feedback-section');
  expect(await within(section).findByRole('alert')).toHaveTextContent('撤销请求未到达服务端');
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 3 · 无效 1 · 独立有效 2',
  );
  expect(within(section).getByRole('button', { name: '重试撤销' })).toBeInTheDocument();

  // The first request may have committed server-side while its response was lost. A repeated DELETE
  // is a 200 no-op and must be rendered as "no current feedback" without a second decrement.
  request.mockResolvedValueOnce({
    experienceId,
    outcome: null,
    helpedCount: 3,
    notHelpfulCount: 1,
    distinctHelpedCount: 2,
  });
  fireEvent.click(within(section).getByRole('button', { name: '重试撤销' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-notice')).toHaveTextContent('已撤销应用反馈'),
  );
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 3 · 无效 1 · 独立有效 2',
  );
  expect(request.mock.calls.filter(([call]) => call.method === 'DELETE')).toHaveLength(2);
});

it('withdraws a not_helpful selection as well', async () => {
  mockDetail(
    experienceDetail({
      viewerFeedbackOutcome: 'not_helpful',
      helpedCount: 1,
      notHelpfulCount: 3,
      distinctHelpedCount: 1,
    }),
  );
  renderDetail();
  await shown();
  request.mockResolvedValueOnce({
    experienceId,
    outcome: null,
    helpedCount: 1,
    notHelpfulCount: 2,
    distinctHelpedCount: 1,
  });
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('title', '再次点击取消');
  fireEvent.click(screen.getByRole('button', { name: '应用无效' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-notice')).toHaveTextContent('已撤销应用反馈。'),
  );
  expect(screen.getByTestId('experience-feedback-notice')).not.toHaveTextContent('计数');
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 1 · 无效 2 · 独立有效 1',
  );
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ method: 'DELETE', path: `${detailPath}/feedback` }),
  );
});

it.each([
  ['http', new HttpError('http', '撤销服务失败', 500), '撤销服务失败'],
  ['timeout', new HttpError('timeout', '接口请求超时'), '撤销请求超时'],
] as const)('keeps the selection on a failed withdrawal (%s)', async (_kind, error, message) => {
  mockDetail(
    experienceDetail({
      viewerFeedbackOutcome: 'helped',
      helpedCount: 3,
      notHelpfulCount: 1,
      distinctHelpedCount: 2,
    }),
  );
  renderDetail();
  await shown();
  request.mockRejectedValueOnce(error);
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  const section = screen.getByTestId('experience-feedback-section');
  expect(await within(section).findByRole('alert')).toHaveTextContent(message);
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 3 · 无效 1 · 独立有效 2',
  );
  expect(within(section).getByRole('button', { name: '重试撤销' })).toBeInTheDocument();
});

it('lets a new server snapshot clear a selection withdrawn elsewhere', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({
              viewerFeedbackOutcome: 'helped',
              helpedCount: 3,
              notHelpfulCount: 1,
              distinctHelpedCount: 2,
              viewerCanReview: true,
            }),
          )
        : reread.promise;
    }
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');

  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  await act(async () =>
    reread.resolve(
      experienceDetail({
        quality: 'verified',
        viewerCanReview: true,
        viewerFeedbackOutcome: null,
        helpedCount: 2,
        notHelpfulCount: 1,
        distinctHelpedCount: 2,
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-quality-badge')).toHaveTextContent('已终审'),
  );
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 2 · 无效 1 · 独立有效 2',
  );
});

it('does not let a review-triggered GET started earlier overwrite a newer feedback overlay', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({
              viewerCanReview: true,
              viewerFeedbackOutcome: 'helped',
              helpedCount: 3,
              notHelpfulCount: 1,
              distinctHelpedCount: 2,
            }),
          )
        : reread.promise;
    }
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    if (method === 'POST')
      return Promise.resolve({
        experienceId,
        outcome: 'not_helpful',
        helpedCount: 2,
        notHelpfulCount: 2,
        distinctHelpedCount: 2,
      });
    if (method === 'DELETE')
      return Promise.resolve({
        experienceId,
        outcome: null,
        helpedCount: 1,
        notHelpfulCount: 2,
        distinctHelpedCount: 1,
      });
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  await waitFor(() => expect(reads).toBe(2));

  fireEvent.click(screen.getByRole('button', { name: '应用无效' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  );

  // The GET was started before the POST settled. Its old helped snapshot must not clear the overlay.
  await act(async () =>
    reread.resolve(
      experienceDetail({
        quality: 'verified',
        viewerCanReview: true,
        viewerFeedbackOutcome: 'helped',
        helpedCount: 3,
        notHelpfulCount: 1,
        distinctHelpedCount: 2,
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-quality-badge')).toHaveTextContent('已终审'),
  );
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 2 · 无效 2 · 独立有效 2',
  );
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');

  // Clicking the actual current selection withdraws it; the stale helped selection must not be used.
  fireEvent.click(screen.getByRole('button', { name: '应用无效' }));
  await waitFor(() =>
    expect(request.mock.calls.some(([call]) => call.method === 'DELETE')).toBe(true),
  );
  expect(request.mock.calls.filter(([call]) => call.method === 'POST')).toHaveLength(1);
});

it('does not clear a failed POST retry key when an older reread arrives', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  let posts = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(experienceDetail({ viewerCanReview: true }))
        : reread.promise;
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    if (method === 'POST') {
      posts += 1;
      if (posts === 1) return Promise.reject(new HttpError('network', '反馈网络失败'));
      return Promise.resolve({
        experienceId,
        outcome: 'helped',
        helpedCount: 4,
        notHelpfulCount: 1,
        distinctHelpedCount: 3,
      });
    }
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  await waitFor(() => expect(reads).toBe(2));

  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  const section = screen.getByTestId('experience-feedback-section');
  expect(await within(section).findByRole('alert')).toHaveTextContent('反馈网络失败');
  const failed = request.mock.calls
    .map(([call]) => call)
    .filter((call) => call.method === 'POST')
    .at(-1);

  // The reread started before the POST settled; it must not clear the failed key or retry surface.
  await act(async () =>
    reread.resolve(
      experienceDetail({ quality: 'verified', viewerCanReview: true, viewerFeedbackOutcome: null }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-quality-badge')).toHaveTextContent('已终审'),
  );
  expect(within(section).getByRole('alert')).toHaveTextContent('反馈网络失败');
  fireEvent.click(within(section).getByRole('button', { name: '重试本次反馈' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent('有效 4'),
  );
  const retried = request.mock.calls
    .map(([call]) => call)
    .filter((call) => call.method === 'POST')
    .at(-1);
  expect(retried?.body).toEqual(failed?.body);
});

it('lets a genuinely fresh reread replace a local overlay with the server value', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(experienceDetail({ viewerCanReview: true, viewerFeedbackOutcome: null }))
        : reread.promise;
    }
    if (method === 'POST')
      return Promise.resolve({
        experienceId,
        outcome: 'helped',
        helpedCount: 4,
        notHelpfulCount: 1,
        distinctHelpedCount: 3,
      });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 4 · 无效 1 · 独立有效 3',
    ),
  );

  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  await waitFor(() => expect(reads).toBe(2));
  await act(async () =>
    reread.resolve(
      experienceDetail({
        quality: 'verified',
        viewerCanReview: true,
        viewerFeedbackOutcome: 'not_helpful',
        helpedCount: 5,
        notHelpfulCount: 2,
        distinctHelpedCount: 5,
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 5 · 无效 2 · 独立有效 5',
    ),
  );
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');
});

it('allows an expired entry to withdraw its current feedback but not add or re-judge', async () => {
  mockDetail(
    experienceDetail({
      expired: true,
      viewerFeedbackOutcome: 'helped',
      helpedCount: 3,
      notHelpfulCount: 1,
      distinctHelpedCount: 2,
    }),
  );
  renderDetail();
  await shown();
  expect(screen.getByRole('button', { name: '应用有效' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
  expect(screen.getByTestId('experience-expired-notice')).toHaveTextContent('本人已有反馈可撤销');
  request.mockResolvedValueOnce({
    experienceId,
    outcome: null,
    helpedCount: 2,
    notHelpfulCount: 1,
    distinctHelpedCount: 2,
  });
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute(
      'aria-pressed',
      'false',
    ),
  );
  expect(request.mock.calls.some(([call]) => call.method === 'POST')).toBe(false);
});

it('disables both feedback actions for an expired entry with no current feedback', async () => {
  mockDetail(experienceDetail({ expired: true, viewerFeedbackOutcome: null }));
  renderDetail();
  await shown();
  expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
  expect(screen.getByTestId('experience-expired-notice')).not.toHaveTextContent('可撤销');
  expect(screen.getByTestId('experience-expired-notice')).toHaveTextContent('不能新增或改判反馈');
});

it('does not promise withdrawal in the expired notice when the server cannot withdraw', async () => {
  mockDetail(experienceDetail({ expired: true, viewerFeedbackOutcome: undefined }));
  renderDetail();
  await shown();
  expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
  expect(screen.getByTestId('experience-expired-notice')).not.toHaveTextContent('可撤销');
});

it('degrades safely when the server does not send viewerFeedbackOutcome', async () => {
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'GET' && path === detailPath)
      return experienceDetail({ viewerFeedbackOutcome: undefined });
    if (method === 'GET' && path === agentPath) return { id: creatorId, ownerId: 'other' };
    if (method === 'POST')
      return {
        experienceId,
        outcome: 'helped',
        helpedCount: 4,
        notHelpfulCount: 1,
        distinctHelpedCount: 3,
      };
    throw new Error(path);
  });
  renderDetail();
  await shown();
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  );

  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await screen.findByTestId('experience-feedback-hint')).toHaveTextContent(
    '当前服务版本不支持撤销',
  );
  expect(request.mock.calls.filter(([call]) => call.method === 'DELETE')).toHaveLength(0);
});

it('recovers withdrawal capability when a later reread returns the viewer field', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({ viewerFeedbackOutcome: undefined, viewerCanReview: true }),
          )
        : reread.promise;
    }
    if (method === 'POST')
      return Promise.resolve({
        experienceId,
        outcome: 'helped',
        helpedCount: 3,
        notHelpfulCount: 1,
        distinctHelpedCount: 2,
      });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'DELETE')
      return Promise.resolve({
        experienceId,
        outcome: null,
        helpedCount: 2,
        notHelpfulCount: 1,
        distinctHelpedCount: 2,
      });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  );

  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  await act(async () =>
    reread.resolve(
      experienceDetail({
        quality: 'verified',
        viewerCanReview: true,
        viewerFeedbackOutcome: 'helped',
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(request.mock.calls.some(([call]) => call.method === 'DELETE')).toBe(true),
  );
});

it('degrades to a clear old-deployment message on DELETE 404 without a business code', async () => {
  mockDetail(experienceDetail({ viewerFeedbackOutcome: 'helped' }));
  renderDetail();
  await shown();
  request.mockRejectedValueOnce(new HttpError('http', 'not found', 404));
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  const section = screen.getByTestId('experience-feedback-section');
  expect(await within(section).findByRole('alert')).toHaveTextContent('当前部署不支持撤销反馈');
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  // The unsupported state is intentionally sticky within this mount; there is no fake recovery button.
  expect(within(section).queryByRole('button', { name: '重新读取条目' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await screen.findByTestId('experience-feedback-hint')).toHaveTextContent(
    '当前服务版本不支持撤销',
  );
  expect(request.mock.calls.filter(([call]) => call.method === 'DELETE')).toHaveLength(1);
  expect(screen.queryByTestId('experience-feedback-notice')).not.toBeInTheDocument();
});

it('keeps the existing terminal flow for DELETE 404 with code 13000', async () => {
  mockDetail(experienceDetail({ viewerFeedbackOutcome: 'helped' }));
  renderDetail();
  await shown();
  request.mockRejectedValueOnce(new HttpError('http', 'not found', 404, 13000));
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  const section = screen.getByTestId('experience-feedback-section');
  expect(await within(section).findByRole('alert')).toHaveTextContent('条目不存在或已删除');
  expect(within(section).getByRole('button', { name: '重新读取条目' })).toBeInTheDocument();
  expect(within(section).getByRole('link', { name: '返回目录' })).toHaveAttribute(
    'href',
    '/experiences?quality=unverified',
  );
  // 13000 is a terminal lock too: the old selection is kept for context, never as a usable action.
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(request.mock.calls.filter(([call]) => call.method === 'DELETE')).toHaveLength(1);
});

it.each([false, undefined])(
  'renders quality and judgment inline with no drawer, and fail-closes review controls when viewerCanReview is %s',
  async (viewerCanReview) => {
    mockDetail(experienceDetail({ viewerCanReview, judgment: emptyJudgment }));
    renderDetail();
    await shown();
    expect(screen.queryByRole('dialog', { name: '质量与判断' })).not.toBeInTheDocument();
    expect(screen.getByTestId('experience-quality-judgment')).toBeInTheDocument();
    expect(screen.getByTestId('experience-judgment-panel')).toBeInTheDocument();
    expect(screen.getByText('本次快照没有可展示的维度结论。')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /进行人工终审|修改终审结论/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '终审理由（必填）' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '终审通过（verified）' })).not.toBeInTheDocument();
  },
);

it('expands reviewer review in place, keeps it mounted while in flight and uses the PATCH receipt plus reread', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const review = deferred<unknown>();
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({ viewerCanReview: true, judgmentSuppressed: true, judgment: null }),
          )
        : reread.promise;
    }
    if (method === 'PATCH') return review.promise;
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  expect(screen.queryByRole('textbox', { name: '终审理由（必填）' })).not.toBeInTheDocument();
  expect(screen.getByTestId('experience-judgment-suppressed')).toHaveTextContent(
    '终审为「已终审」后可对照',
  );
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await within(panel).findByTestId('experience-review-close-wait')).toHaveTextContent(
    '完成前不能收起',
  );
  expect(within(panel).getByRole('button', { name: '收起终审' })).toBeDisabled();
  fireEvent.click(within(panel).getByRole('button', { name: '收起终审' }));
  expect(screen.getByTestId('experience-review-panel')).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '终审理由（必填）' })).toBeInTheDocument();

  // The status is the receipt, not the requested quality.
  await act(async () =>
    review.resolve({ id: experienceId, quality: 'suspect', verifiedBy: 'admin', verifiedAt: null }),
  );
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：可疑',
  );
  expect(screen.getByTestId('experience-quality-badge')).toHaveAttribute('aria-busy', 'true');
  expect(screen.getByTestId('experience-governance-quality')).toHaveAttribute('aria-busy', 'true');
  expect(screen.getByText('正在重新读取条目以核对当前质量与判断。')).toBeInTheDocument();
  expect(screen.queryByText('未终审')).not.toBeInTheDocument();

  await act(async () =>
    reread.resolve(
      experienceDetail({
        quality: 'suspect',
        viewerCanReview: true,
        judgmentSuppressed: true,
        judgment: null,
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-quality-badge')).toHaveTextContent('可疑'),
  );
  expect(screen.getByTestId('experience-review-status')).toHaveTextContent('已记录终审结果：可疑');
  expect(screen.getByTestId('experience-judgment-suppressed')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('keeps the inline review receipt, stale quality and feedback receipt when a review reread fails', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({
              viewerCanReview: true,
              quality: 'unverified',
              viewerFeedbackOutcome: 'helped',
              helpedCount: 4,
              notHelpfulCount: 1,
              distinctHelpedCount: 3,
            }),
          )
        : reread.promise;
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
  await act(async () => reread.reject(new HttpError('http', '刷新服务失败', 500)));
  expect(await screen.findByTestId('experience-refresh-error')).toHaveTextContent(
    '当前保留上次读取内容',
  );
  expect(screen.getByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
  expect(screen.getByTestId('experience-governance-quality')).toHaveTextContent('上次读取：未终审');
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 4 · 无效 1 · 独立有效 3',
  );
  expect(screen.getByRole('textbox', { name: '终审理由（必填）' })).toBeInTheDocument();
  expect(screen.getAllByTestId('experience-refresh-error')).toHaveLength(1);
});

it('keeps a POST overlay over a clearly different entry snapshot when review succeeds but its reread fails', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({
              viewerCanReview: true,
              viewerFeedbackOutcome: null,
              helpedCount: 2,
              notHelpfulCount: 1,
              distinctHelpedCount: 2,
            }),
          )
        : reread.promise;
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    if (method === 'POST')
      return Promise.resolve({
        experienceId,
        outcome: 'helped',
        helpedCount: 9,
        notHelpfulCount: 4,
        distinctHelpedCount: 7,
      });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 9 · 无效 4 · 独立有效 7',
    ),
  );

  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
  await act(async () => reread.reject(new HttpError('http', '刷新服务失败', 500)));

  // The initial entry (2/1/2, no selection) is clearly different from the POST overlay (9/4/7).
  // A review success must not reset the overlay even when its reread fails.
  expect(await screen.findByTestId('experience-refresh-error')).toBeInTheDocument();
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
    '有效 9 · 无效 4 · 独立有效 7',
  );
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
});

it('retries a failed review reread from the page alert and refreshes quality and judgment inline', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  const retryRead = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      if (reads === 1)
        return Promise.resolve(
          experienceDetail({ viewerCanReview: true, judgmentSuppressed: true, judgment: null }),
        );
      if (reads === 2) return reread.promise;
      return retryRead.promise;
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
  await act(async () => reread.reject(new HttpError('http', '刷新失败', 500)));
  expect(await screen.findByTestId('experience-refresh-error')).toBeInTheDocument();
  fireEvent.click(
    within(screen.getByTestId('experience-refresh-error')).getByRole('button', {
      name: '重试刷新',
    }),
  );
  await waitFor(() => expect(reads).toBe(3));
  expect(screen.queryByTestId('experience-refresh-error')).not.toBeInTheDocument();
  expect(screen.getByTestId('experience-quality-badge')).toHaveTextContent('上次读取：未终审');

  await act(async () =>
    retryRead.resolve(
      experienceDetail({
        quality: 'verified',
        viewerCanReview: true,
        judgmentSuppressed: false,
        judgment: emptyJudgment,
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-quality-badge')).toHaveTextContent('已终审'),
  );
  expect(screen.getByText('本次快照没有可展示的维度结论。')).toBeInTheDocument();
  expect(screen.queryByTestId('experience-judgment-suppressed')).not.toBeInTheDocument();
  expect(screen.getByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
});

it('clears a previous review error on collapse/reopen and preserves the reason draft', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockDetail(experienceDetail({ viewerCanReview: true }));
  renderDetail();
  await shown();
  let panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  request.mockRejectedValueOnce(new HttpError('http', '终审服务失败', 500));
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await within(panel).findByRole('alert')).toHaveTextContent('终审服务失败');
  fireEvent.click(within(panel).getByRole('button', { name: '收起终审' }));
  expect(reviewTrigger()).toBeInTheDocument();

  panel = await openReview();
  expect(within(panel).queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByTestId('experience-review-status')).not.toBeInTheDocument();
  expect(within(panel).getByRole('textbox', { name: '终审理由（必填）' })).toHaveValue('独立验证');
});

it('keeps the review receipt across collapse/reopen and clears it only when the next submission starts', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let reads = 0;
  let patches = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(experienceDetail({ viewerCanReview: true }))
        : reread.promise;
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'PATCH') {
      patches += 1;
      if (patches === 1)
        return Promise.resolve({
          id: experienceId,
          quality: 'verified',
          verifiedBy: 'admin',
          verifiedAt: null,
        });
      return Promise.reject(new HttpError('http', '第二次终审失败', 500));
    }
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  let panel = await openReview();
  expect(screen.getByRole('button', { name: '收起终审' })).toHaveAttribute('aria-expanded', 'true');
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );

  fireEvent.click(screen.getByRole('button', { name: '收起终审' }));
  expect(screen.getByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
  panel = await openReview();
  expect(screen.getByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );

  // The next submission is the only event that clears the previous success receipt.
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '第二次复核' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(screen.queryByTestId('experience-review-status')).not.toBeInTheDocument();
  expect(await within(panel).findByRole('alert')).toHaveTextContent('第二次终审失败');
});

it('keeps the review receipt when a feedback write succeeds afterwards', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(experienceDetail({ viewerCanReview: true }))
        : Promise.resolve(experienceDetail({ quality: 'verified', viewerCanReview: true }));
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: null,
      });
    if (method === 'POST')
      return Promise.resolve({
        experienceId,
        outcome: 'helped',
        helpedCount: 6,
        notHelpfulCount: 1,
        distinctHelpedCount: 4,
      });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );

  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent('有效 6'),
  );
  expect(screen.getByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
});

it('keeps the in-flight review surface mounted even if a new snapshot removes viewerCanReview', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const review = deferred<unknown>();
  const reread = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      if (reads === 1) {
        return Promise.resolve(
          experienceDetail({ viewerCanReview: true, viewerFeedbackOutcome: 'helped' }),
        );
      }
      if (reads === 2) return reread.promise;
      return Promise.resolve(experienceDetail({ viewerCanReview: false }));
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'DELETE') return Promise.reject(new HttpError('http', 'not found', 404, 13000));
    if (method === 'PATCH') return review.promise;
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await screen.findByTestId('experience-feedback-terminal-lock')).toBeInTheDocument();

  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  fireEvent.click(
    within(screen.getByTestId('experience-feedback-section')).getByRole('button', {
      name: '重新读取条目',
    }),
  );
  await waitFor(() => expect(reads).toBe(2));
  await act(async () =>
    reread.resolve(experienceDetail({ viewerCanReview: false, viewerFeedbackOutcome: 'helped' })),
  );
  expect(screen.getByTestId('experience-review-panel')).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '终审理由（必填）' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '收起终审' })).toBeDisabled();

  await act(async () =>
    review.resolve({
      id: experienceId,
      quality: 'verified',
      verifiedBy: 'admin',
      verifiedAt: null,
    }),
  );
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );
});

it('keeps the review trigger mounted with aria-expanded/controls and returns focus on collapse', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockDetail(experienceDetail({ viewerCanReview: true }));
  renderDetail();
  await shown();
  const trigger = reviewTrigger();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(trigger).not.toHaveAttribute('aria-controls');
  fireEvent.click(trigger);
  expect(screen.getByRole('button', { name: '收起终审' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: '收起终审' })).toHaveAttribute(
    'aria-controls',
    'experience-review-form',
  );
  expect(screen.getByRole('heading', { name: '人工终审' })).toHaveFocus();
  const form = document.getElementById('experience-review-form');
  expect(form).not.toBeNull();
  expect(scrollCalls.at(-1)?.target).toBe(form);
  expect(scrollCalls.at(-1)?.options).toEqual({ block: 'center' });
  fireEvent.click(screen.getByRole('button', { name: '收起终审' }));
  await waitFor(() => expect(reviewTrigger()).toHaveFocus());
  expect(reviewTrigger()).not.toHaveAttribute('aria-controls');
});

it('uses the real PATCH receipt quality for the inline success status', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockDetail(experienceDetail({ viewerCanReview: true }));
  renderDetail();
  await shown();
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立复核' },
  });
  request.mockResolvedValueOnce({
    id: experienceId,
    quality: 'suspect',
    verifiedBy: 'admin',
    verifiedAt: null,
  });
  request.mockResolvedValueOnce(
    experienceDetail({
      quality: 'suspect',
      viewerCanReview: true,
      judgmentSuppressed: true,
      judgment: null,
    }),
  );
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：可疑',
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-quality-badge')).toHaveTextContent('可疑'),
  );
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ method: 'PATCH', body: { quality: 'verified', reason: '独立复核' } }),
  );
});

it('requires a reason for a reviewer and does not show a success status on failure', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockDetail(experienceDetail({ viewerCanReview: true }));
  renderDetail();
  await shown();
  const panel = await openReview();
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await within(panel).findByRole('alert')).toHaveTextContent('终审理由必填');
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  request.mockRejectedValueOnce(new HttpError('http', '终审服务失败', 500));
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await within(panel).findByRole('alert')).toHaveTextContent('终审服务失败');
  expect(screen.queryByTestId('experience-review-status')).not.toBeInTheDocument();
  expect(request.mock.calls.filter(([call]) => call.method === 'GET')).toHaveLength(1);
});

it('allows direct creator/admin and exact owner proxy management, failing closed on proxy errors', async () => {
  mockAuth.user = { id: 'reader', role: 'editor' };
  mockDetail(experienceDetail(), { owner: { id: creatorId, ownerId: 'reader' } });
  const ownerView = renderDetail();
  await shown();
  expect(await screen.findByRole('button', { name: '编辑' })).toBeInTheDocument();
  ownerView.unmount();

  mockDetail(experienceDetail(), { ownerError: new HttpError('network', '权限网络失败') });
  renderDetail();
  await shown();
  expect(await screen.findByRole('alert')).toHaveTextContent('无法确认写权限');
  expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
});

it.each([403, 404])('does not authorize owner proxy on %s', async (status) => {
  mockDetail(experienceDetail(), { ownerError: new HttpError('http', ' denied ', status) });
  renderDetail();
  await shown();
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: agentPath })),
  );
  expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
});

it('shows management to a direct creator without an owner probe', async () => {
  mockAuth.user = { id: creatorId, role: 'editor' };
  mockDetail();
  renderDetail();
  await shown();
  expect(await screen.findByRole('button', { name: '编辑' })).toBeInTheDocument();
  expect(request.mock.calls.some(([call]) => call.path.startsWith('/agents/'))).toBe(false);
});

it('keeps the real reviewer identity in detail provenance', async () => {
  mockDetail(experienceDetail({ verifiedByName: 'Reviewer' }));
  renderDetail();
  await shown();
  const aside = screen.getByTestId('experience-desktop-aside');
  expect(within(aside).getByText('终审人')).toBeInTheDocument();
  expect(within(aside).getByText('Reviewer')).toBeInTheDocument();
});

it('keeps the default reading flow content-led with inline quality after a thin divider', async () => {
  mockDetail(
    experienceDetail({
      viewerCanReview: true,
      updatedAt: '2026-11-04T02:00:00.000Z',
      verifiedByName: 'Reviewer',
      verifiedAt: '2026-11-05T02:00:00.000Z',
      sourceProject: 'agent-chamber',
      expiresAt: '2026-12-31T00:00:00.000Z',
    }),
  );
  renderDetail();
  const article = await shown();
  const provenance = screen.getByTestId('experience-mobile-provenance');
  const feedback = screen.getByTestId('experience-feedback-section');
  const quality = screen.getByTestId('experience-quality-judgment');
  expect(within(provenance).getByText(/录入 /)).toBeInTheDocument();
  expect(within(provenance).getByText('终审 Reviewer')).toBeInTheDocument();

  const details = within(provenance).getByTestId('experience-mobile-governance-details');
  expect(details).not.toHaveAttribute('open');
  const detailsContent = within(details).getByTestId(
    'experience-mobile-governance-details-content',
  );
  expect(within(detailsContent).getByText('适用条件')).toBeInTheDocument();
  expect(within(detailsContent).getByText('econnrefused')).toBeInTheDocument();
  expect(within(detailsContent).getByText('docker')).toBeInTheDocument();
  expect(detailsContent).toHaveTextContent('env.tool docker');
  expect(within(detailsContent).getByText('更新时间')).toBeInTheDocument();
  expect(within(detailsContent).getByText('来源项目（自报）')).toBeInTheDocument();
  expect(within(detailsContent).getByText('过期时间')).toBeInTheDocument();
  expect(within(detailsContent).getByText('终审人')).toBeInTheDocument();
  expect(within(detailsContent).getByText('终审时间')).toBeInTheDocument();
  expect(detailsContent).toHaveTextContent('agent-chamber');

  fireEvent.click(within(details).getByText('查看适用条件与归属'));
  expect(details).toHaveAttribute('open');
  expect(within(details).getByText('收起适用条件与归属')).toBeInTheDocument();

  const ordered = [provenance, article, feedback, quality];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    expect(
      ordered[index].compareDocumentPosition(ordered[index + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  }
  expect(within(quality).getByText('质量与判断')).toBeInTheDocument();
  expect(within(quality).getByTestId('experience-judgment-panel')).toBeInTheDocument();
  expect(reviewTrigger()).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: '终审理由（必填）' })).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '质量与判断' })).not.toBeInTheDocument();

  const aside = screen.getByTestId('experience-desktop-aside');
  expect(aside).toHaveClass('hidden', 'xl:block');
  expect(within(aside).getByText('适用条件详情')).toBeInTheDocument();
});

it('shows an explicit empty applicability value in the mobile conditions only', async () => {
  mockDetail(experienceDetail({ signals: [], domains: [] }));
  renderDetail();
  await shown();
  const provenance = screen.getByTestId('experience-mobile-provenance');
  const conditions = within(provenance).getByText('适用条件').nextElementSibling as HTMLElement;
  expect(within(conditions).getByText('—')).toBeInTheDocument();
});

it('does not reuse a cached body across identities and clears it when a read resolves to 404', async () => {
  mockAuth.user = { id: 'reader', role: 'editor' };
  const secondRead = deferred<unknown>();
  const thirdRead = deferred<unknown>();
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      if (reads === 1) return Promise.resolve(experienceDetail({ title: '旧正文' }));
      if (reads === 2) return secondRead.promise;
      return thirdRead.promise;
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    return Promise.reject(new Error(path));
  });
  const view = renderDetail();
  expect(await screen.findByRole('heading', { name: '旧正文' })).toBeInTheDocument();

  mockAuth.user = { id: 'reader-2', role: 'editor' };
  view.rerender(
    <ExperienceDetailScene id={experienceId} returnTo="/experiences?quality=unverified" />,
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '正在读取经验详情' })).toBeInTheDocument(),
  );
  expect(screen.queryByRole('heading', { name: '旧正文' })).not.toBeInTheDocument();

  await act(async () => secondRead.reject(new HttpError('http', 'not found', 404, 13000)));
  expect(await screen.findByRole('heading', { name: '经验不存在或已删除' })).toBeInTheDocument();

  mockAuth.user = { id: 'reader', role: 'editor' };
  view.rerender(
    <ExperienceDetailScene id={experienceId} returnTo="/experiences?quality=unverified" />,
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '正在读取经验详情' })).toBeInTheDocument(),
  );
  expect(screen.queryByRole('heading', { name: '旧正文' })).not.toBeInTheDocument();

  await act(async () => thirdRead.resolve(experienceDetail({ title: '新正文' })));
  expect(await screen.findByRole('heading', { name: '新正文' })).toBeInTheDocument();
});

it('does not leak reader-1 feedback overlay or terminal lock into reader-2', async () => {
  mockAuth.user = { id: 'reader-1', role: 'admin' };
  let reads = 0;
  let posts = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({
              viewerFeedbackOutcome: null,
              helpedCount: 2,
              notHelpfulCount: 1,
              distinctHelpedCount: 2,
            }),
          )
        : Promise.resolve(
            experienceDetail({
              viewerFeedbackOutcome: null,
              helpedCount: 1,
              notHelpfulCount: 0,
              distinctHelpedCount: 1,
            }),
          );
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'POST') {
      posts += 1;
      if (posts === 1)
        return Promise.resolve({
          experienceId,
          outcome: 'helped',
          helpedCount: 9,
          notHelpfulCount: 4,
          distinctHelpedCount: 7,
        });
      return Promise.reject(new HttpError('http', 'terminal', 409, 9001));
    }
    return Promise.reject(new Error(path));
  });
  const view = renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 9 · 无效 4 · 独立有效 7',
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: '应用无效' }));
  expect(await screen.findByTestId('experience-feedback-terminal-lock')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();

  mockAuth.user = { id: 'reader-2', role: 'admin' };
  view.rerender(
    <ExperienceDetailScene id={experienceId} returnTo="/experiences?quality=unverified" />,
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 1 · 无效 0 · 独立有效 1',
    ),
  );
  expect(screen.queryByTestId('experience-feedback-terminal-lock')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '应用有效' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('button', { name: '应用无效' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('resets unsupported withdrawal capability when the identity changes', async () => {
  mockAuth.user = { id: 'reader-1', role: 'admin' };
  let reads = 0;
  let deletes = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      reads += 1;
      return reads === 1
        ? Promise.resolve(
            experienceDetail({
              viewerFeedbackOutcome: 'helped',
              helpedCount: 3,
              notHelpfulCount: 1,
              distinctHelpedCount: 2,
            }),
          )
        : Promise.resolve(
            experienceDetail({
              viewerFeedbackOutcome: 'helped',
              helpedCount: 5,
              notHelpfulCount: 2,
              distinctHelpedCount: 4,
            }),
          );
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'DELETE') {
      deletes += 1;
      if (deletes === 1) return Promise.reject(new HttpError('http', 'not found', 404));
      return Promise.resolve({
        experienceId,
        outcome: null,
        helpedCount: 2,
        notHelpfulCount: 1,
        distinctHelpedCount: 2,
      });
    }
    return Promise.reject(new Error(path));
  });
  const view = renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('当前部署不支持撤销反馈');
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  expect(await screen.findByTestId('experience-feedback-hint')).toHaveTextContent(
    '当前服务版本不支持撤销',
  );
  expect(deletes).toBe(1);

  mockAuth.user = { id: 'reader-2', role: 'admin' };
  view.rerender(
    <ExperienceDetailScene id={experienceId} returnTo="/experiences?quality=unverified" />,
  );
  await waitFor(() =>
    expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent(
      '有效 5 · 无效 2 · 独立有效 4',
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  await waitFor(() => expect(deletes).toBe(2));
  expect(screen.queryByTestId('experience-feedback-hint')).not.toBeInTheDocument();
});

it('shows suspect/expired warnings, disables feedback and renders suggested judgment inline only when suggested', async () => {
  mockDetail(
    experienceDetail({
      quality: 'suspect',
      expired: true,
      viewerCanReview: false,
      judgment: {
        ...emptyJudgment,
        intentSuggestion: { verdict: 'keep', value: null, confidence: 0.9 },
        domainSuggestion: { verdict: 'suggested', value: 'docker', confidence: 0.7 },
      },
    }),
  );
  renderDetail();
  await shown();
  expect(screen.getByTestId('experience-suspect-notice')).toBeVisible();
  expect(screen.getByTestId('experience-expired-notice')).toBeVisible();
  expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
  expect(screen.getByTestId('experience-judgment-body')).toHaveTextContent('建议值 docker');
  expect(screen.getByTestId('experience-judgment-body')).toHaveTextContent('保持现状');
  expect(screen.getByTestId('experience-judgment-body')).not.toHaveTextContent('建议值 null');
});

it('keeps a failed deletion on detail and navigates to the safe directory only after success', async () => {
  mockAuth.user = { id: creatorId, role: 'editor' };
  mockDetail();
  renderDetail();
  await shown();
  fireEvent.click(await screen.findByRole('button', { name: '删除' }));
  request.mockRejectedValueOnce(new HttpError('http', '删除失败', 500));
  fireEvent.click(screen.getByRole('button', { name: '确认软删' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('删除失败');
  expect(mockPush).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ id: experienceId, deleted: true });
  fireEvent.click(screen.getByRole('button', { name: '确认软删' }));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/experiences?quality=unverified'));
});

it('maps 404 to a directory action without retrying the same ID', async () => {
  request.mockRejectedValue(new HttpError('http', 'not found', 404, 13000));
  renderDetail();
  expect(await screen.findByRole('heading', { name: '经验不存在或已删除' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '返回经验目录' })).toHaveAttribute(
    'href',
    '/experiences?quality=unverified',
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
});

it.each([9001, 9002])(
  'treats feedback conflict %s as terminal and keeps toggles locked until a fresh ready',
  async (code) => {
    mockDetail();
    renderDetail();
    await shown();
    request.mockRejectedValueOnce(new HttpError('http', 'terminal', 409, code));
    fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
    const section = screen.getByTestId('experience-feedback-section');
    expect(await within(section).findByRole('alert')).toHaveTextContent('反馈操作已暂停');
    expect(within(section).queryByRole('button', { name: '重试本次反馈' })).not.toBeInTheDocument();
    expect(within(section).getByRole('link', { name: '返回目录' })).toHaveAttribute(
      'href',
      '/experiences?quality=unverified',
    );
    expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();

    const reread = deferred<unknown>();
    request.mockImplementation(({ path, method = 'GET' }) => {
      if (method === 'GET' && path === detailPath) return reread.promise;
      if (method === 'GET' && path === agentPath)
        return Promise.resolve({ id: creatorId, ownerId: 'other' });
      return Promise.reject(new Error(path));
    });
    fireEvent.click(within(section).getByRole('button', { name: '重新读取条目' }));
    // Starting the reread must not unlock anything early.
    expect(screen.getByRole('button', { name: '应用有效' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '应用无效' })).toBeDisabled();
    await act(async () =>
      reread.resolve(experienceDetail({ helpedCount: 9, viewerFeedbackOutcome: null })),
    );
    await waitFor(() =>
      expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent('有效 9'),
    );
    expect(screen.getByRole('button', { name: '应用有效' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '应用无效' })).toBeEnabled();
    expect(screen.queryByTestId('experience-feedback-terminal-lock')).not.toBeInTheDocument();
    expect(request.mock.calls.filter(([call]) => call.method === 'POST')).toHaveLength(1);
  },
);

it('lets feedback finish while review is pending and preserves the review reread', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const review = deferred<unknown>();
  const feedback = deferred<unknown>();
  let reviewSignal: AbortSignal | undefined;
  let feedbackSignal: AbortSignal | undefined;
  let reads = 0;
  request.mockImplementation(({ path, method = 'GET', signal }) => {
    if (method === 'GET') {
      reads += 1;
      return Promise.resolve(
        experienceDetail({
          viewerCanReview: true,
          quality: reads > 1 ? 'verified' : 'unverified',
          // The real server snapshot after the reread includes the reader's committed feedback.
          viewerFeedbackOutcome: reads > 1 ? 'helped' : null,
          helpedCount: reads > 1 ? 4 : 2,
          notHelpfulCount: 1,
          distinctHelpedCount: reads > 1 ? 3 : 2,
        }),
      );
    }
    if (method === 'PATCH') {
      reviewSignal = signal;
      return review.promise;
    }
    if (method === 'POST') {
      feedbackSignal = signal;
      return feedback.promise;
    }
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  const feedbackSection = screen.getByTestId('experience-feedback-section');
  expect(within(feedbackSection).getByRole('button', { name: '处理中…' })).toHaveAttribute(
    'aria-busy',
    'true',
  );
  expect(within(feedbackSection).getByRole('button', { name: '应用无效' })).not.toHaveAttribute(
    'aria-busy',
  );
  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '独立验证' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  fireEvent.click(within(panel).getByRole('button', { name: '标记可疑（suspect）' }));
  expect(request.mock.calls.filter(([call]) => call.method === 'PATCH')).toHaveLength(1);
  expect(reviewSignal?.aborted).toBe(false);
  expect(feedbackSignal?.aborted).toBe(false);
  await act(async () =>
    feedback.resolve({
      experienceId,
      outcome: 'helped',
      helpedCount: 4,
      notHelpfulCount: 1,
      distinctHelpedCount: 3,
    }),
  );
  expect(await screen.findByTestId('experience-feedback-counts')).toHaveTextContent('有效 4');
  await act(async () =>
    review.resolve({
      id: experienceId,
      quality: 'verified',
      verifiedBy: 'admin',
      verifiedAt: null,
    }),
  );
  await waitFor(() => expect(reads).toBe(2));
  expect(await screen.findByRole('button', { name: '终审通过（verified）' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '应用有效' })).toBeEnabled();
  expect(screen.getByTestId('experience-feedback-counts')).toHaveTextContent('有效 4');
  expect(screen.getByRole('button', { name: '应用有效' })).toHaveAttribute('aria-pressed', 'true');
  expect(reviewSignal?.aborted).toBe(false);
  expect(feedbackSignal?.aborted).toBe(false);
});

it('allows deletion and feedback to run independently without either aborting the other', async () => {
  mockAuth.user = { id: creatorId, role: 'editor' };
  const removing = deferred<unknown>();
  const feedback = deferred<unknown>();
  let deleteSignal: AbortSignal | undefined;
  let feedbackSignal: AbortSignal | undefined;
  request.mockImplementation(({ path, method = 'GET', signal }) => {
    if (method === 'GET') return Promise.resolve(experienceDetail());
    if (method === 'DELETE') {
      deleteSignal = signal;
      return removing.promise;
    }
    if (method === 'POST') {
      feedbackSignal = signal;
      return feedback.promise;
    }
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '应用有效' }));
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  fireEvent.click(screen.getByRole('button', { name: '确认软删' }));
  expect(deleteSignal?.aborted).toBe(false);
  expect(feedbackSignal?.aborted).toBe(false);
  await act(async () =>
    feedback.resolve({
      experienceId,
      outcome: 'helped',
      helpedCount: 6,
      notHelpfulCount: 1,
      distinctHelpedCount: 4,
    }),
  );
  expect(await screen.findByTestId('experience-feedback-counts')).toHaveTextContent('有效 6');
  await act(async () => removing.resolve({ id: experienceId, deleted: true }));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/experiences?quality=unverified'));
  expect(screen.getByRole('button', { name: '应用有效' })).toBeEnabled();
});

it('shows admin management without an owner probe and retries an indeterminate proxy check', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockDetail();
  const adminView = renderDetail();
  await shown();
  expect(await screen.findByRole('button', { name: '编辑' })).toBeInTheDocument();
  expect(request.mock.calls.some(([call]) => call.path.startsWith('/agents/'))).toBe(false);
  adminView.unmount();

  mockAuth.user = { id: 'reader', role: 'editor' };
  mockDetail(experienceDetail(), { ownerError: new HttpError('network', '无法确认') });
  renderDetail();
  await shown();
  mockDetail(experienceDetail(), { owner: { id: creatorId, ownerId: 'reader' } });
  fireEvent.click(await screen.findByRole('button', { name: '重试权限校验' }));
  expect(await screen.findByRole('button', { name: '编辑' })).toBeInTheDocument();
});

it('allows a reviewer to move suspect to verified and explains review-queue removal on delete', async () => {
  mockAuth.user = { id: creatorId, role: 'editor' };
  mockDetail(experienceDetail({ quality: 'suspect', viewerCanReview: true }));
  renderDetail();
  await shown();
  const panel = await openReview();
  expect(within(panel).getByRole('button', { name: '终审通过（verified）' })).toBeInTheDocument();
  fireEvent.click(within(panel).getByRole('button', { name: '收起终审' }));
  expect(reviewTrigger()).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  expect(screen.getByRole('dialog', { name: '确认软删经验' })).toHaveTextContent(
    '同时退出复核队列',
  );
});

it('does not present cached suspect quality as current while a suspect-to-verified reread is pending or failed', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const reread = deferred<unknown>();
  let detailReads = 0;
  request.mockImplementation(({ path, method = 'GET' }) => {
    if (method === 'GET' && path === detailPath) {
      detailReads += 1;
      return detailReads === 1
        ? Promise.resolve(
            experienceDetail({
              quality: 'suspect',
              viewerCanReview: true,
              verifiedByName: 'Old Reviewer',
              verifiedAt: '2026-11-01T00:00:00Z',
              judgmentSuppressed: true,
              judgment: null,
            }),
          )
        : reread.promise;
    }
    if (method === 'GET' && path === agentPath)
      return Promise.resolve({ id: creatorId, ownerId: 'other' });
    if (method === 'PATCH')
      return Promise.resolve({
        id: experienceId,
        quality: 'verified',
        verifiedBy: 'admin',
        verifiedAt: '2026-11-06T00:00:00Z',
      });
    return Promise.reject(new Error(path));
  });
  renderDetail();
  await shown();
  expect(screen.getByTestId('experience-suspect-notice')).toBeVisible();

  const panel = await openReview();
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '复核通过' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '终审通过（verified）' }));
  expect(await screen.findByTestId('experience-review-status')).toHaveTextContent(
    '已记录终审结果：已终审',
  );

  expect(screen.queryByTestId('experience-suspect-notice')).not.toBeInTheDocument();
  expect(screen.getByTestId('experience-governance-quality')).toHaveTextContent('正在重新读取');
  const mobileDetails = within(
    screen.getByTestId('experience-mobile-governance-details'),
  ).getByTestId('experience-mobile-governance-details-content');
  const aside = screen.getByTestId('experience-desktop-aside');
  expect(within(mobileDetails).getByText('上次读取终审人')).toBeInTheDocument();
  expect(within(mobileDetails).getByText('上次读取终审时间')).toBeInTheDocument();
  expect(within(aside).getByText('上次读取终审人')).toBeInTheDocument();
  expect(within(aside).getByText('上次读取终审时间')).toBeInTheDocument();
  expect(screen.queryByText('终审人')).not.toBeInTheDocument();
  expect(screen.queryByText('终审时间')).not.toBeInTheDocument();

  fireEvent.click(within(panel).getByRole('button', { name: '收起终审' }));
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  const pendingDelete = screen.getByRole('dialog', { name: '确认软删经验' });
  expect(pendingDelete).not.toHaveTextContent('同时退出复核队列');
  fireEvent.click(within(pendingDelete).getByRole('button', { name: '取消' }));

  await act(async () => reread.reject(new HttpError('http', '刷新失败', 500)));
  expect(await screen.findByTestId('experience-refresh-error')).toBeInTheDocument();
  expect(screen.queryByTestId('experience-suspect-notice')).not.toBeInTheDocument();
  expect(
    within(screen.getByTestId('experience-mobile-governance-details-content')).getByText(
      '上次读取终审人',
    ),
  ).toBeInTheDocument();
  expect(
    within(screen.getByTestId('experience-desktop-aside')).getByText('上次读取终审人'),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  const failedDelete = screen.getByRole('dialog', { name: '确认软删经验' });
  expect(failedDelete).not.toHaveTextContent('同时退出复核队列');
  fireEvent.click(within(failedDelete).getByRole('button', { name: '取消' }));
});

it('renders the real Markdown body with blocked external images and safe external links', async () => {
  const content = [
    '## 复现步骤',
    '',
    '正文可见文本。',
    '',
    '![外部图](https://example.com/tracking.png)',
    '',
    '[外部参考](https://example.com/spec)',
  ].join('\n');
  mockDetail(experienceDetail({ content }));
  renderDetail();
  const article = await screen.findByRole('article', { name: /正文/ });
  expect(within(article).getByText('症状与已验证修复。')).toBeInTheDocument();
  expect(within(article).getByRole('heading', { name: '复现步骤' })).toBeInTheDocument();
  expect(within(article).getByText('正文可见文本。')).toBeInTheDocument();
  expect(within(article).getByText('外部图片已阻止 · 外部图')).toBeInTheDocument();
  expect(article.querySelector('img[src="https://example.com/tracking.png"]')).toBeNull();
  const link = within(article).getByRole('link', { name: '外部参考' });
  expect(link).toHaveAttribute('href', 'https://example.com/spec');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
});

it('submits suspect with the real reason and rereads the suspect state inline', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockDetail(
    experienceDetail({
      quality: 'suspect',
      viewerCanReview: true,
      judgmentSuppressed: true,
      judgment: null,
    }),
  );
  renderDetail();
  await shown();
  const panel = await openReview();
  let detailReads = 0;
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'PATCH')
      return {
        id: experienceId,
        quality: 'suspect',
        verifiedBy: 'admin',
        verifiedAt: '2026-11-05T00:00:00Z',
      };
    if (method === 'GET' && path === detailPath) {
      detailReads += 1;
      return experienceDetail({
        quality: 'suspect',
        viewerCanReview: true,
        judgmentSuppressed: true,
        judgment: null,
      });
    }
    throw new Error(path);
  });
  fireEvent.change(within(panel).getByRole('textbox', { name: '终审理由（必填）' }), {
    target: { value: '仍无法复现且环境过时' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '标记可疑（suspect）' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'PATCH',
        body: { quality: 'suspect', reason: '仍无法复现且环境过时' },
      }),
    ),
  );
  await waitFor(() => expect(detailReads).toBe(1));
  expect(await screen.findByTestId('experience-suspect-notice')).toBeVisible();
  expect(await screen.findByTestId('experience-judgment-suppressed')).toHaveTextContent(
    '终审为「已终审」后可对照',
  );
});

it('renders a retryable ErrorState when the detail read fails with 500', async () => {
  request.mockRejectedValue(new HttpError('http', '详情服务失败', 500));
  renderDetail();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('经验详情读取失败');
  expect(alert).toHaveTextContent('详情服务失败');
  expect(within(alert).getByRole('button', { name: '重试' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '返回目录' })).toHaveAttribute(
    'href',
    '/experiences?quality=unverified',
  );
});
