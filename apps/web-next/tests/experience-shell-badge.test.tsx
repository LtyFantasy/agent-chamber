import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Shell from '../src/components/Shell';
import { EXPERIENCE_REVIEW_POLL_MS } from '../src/components/ExperienceReviewBadge';
import { httpRequest } from '../src/lib/http';
import { ThemeProvider } from '../src/theme/ThemeProvider';
import { ToastProvider } from '../src/ui';
import { experienceFacets } from './experience-fixtures';

jest.mock('next/navigation', () => ({ usePathname: () => '/experiences', useRouter: () => ({ replace: jest.fn() }) }));
jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('../src/theme/resolve', () => ({ resolveTokenValue: jest.fn(() => 'resolved:bg') }));
jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn() }));
const request = jest.mocked(httpRequest);
const logout = jest.fn();
const mockAuth = { status: 'authenticated', user: { id: 'reader', name: 'Reader', role: 'editor' }, logout, getAccessToken: () => 'token', refreshAccessToken: jest.fn() };

function renderShell() { return render(<ThemeProvider><ToastProvider><Shell><h1>经验</h1></Shell></ToastProvider></ThemeProvider>); }

beforeEach(() => {
  localStorage.clear();
  request.mockReset(); logout.mockReset(); mockAuth.refreshAccessToken.mockReset();
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
});
afterEach(() => jest.restoreAllMocks());

it('polls at the fixed 30s cadence', () => {
  expect(EXPERIENCE_REVIEW_POLL_MS).toBe(30_000);
});

it.each([
  { viewerIsReviewer: true, unverified: 4, visible: true },  { viewerIsReviewer: true, unverified: 0, visible: false },
  { viewerIsReviewer: false, unverified: 4, visible: false },
  { viewerIsReviewer: undefined, unverified: 4, visible: false },
])('uses the strict reviewer and positive-count gate: %o', async ({ viewerIsReviewer, unverified, visible }) => {
  request.mockResolvedValue(experienceFacets({ viewerIsReviewer, byQuality: { unverified, verified: 0, suspect: 0 } }));
  renderShell();
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/experiences/facets' })));
  if (visible) {
    const badge = await screen.findByTestId('experience-review-badge');
    expect(badge).toHaveTextContent('4');
    expect(badge).toHaveAttribute('href', '/experiences?quality=unverified');
    expect(badge).toHaveClass('min-h-11', 'min-w-11');
  } else await waitFor(() => expect(screen.queryByTestId('experience-review-badge')).not.toBeInTheDocument());
});

it('keeps one review shortcut in the compact label and returns focus on Escape', async () => {
  request.mockResolvedValue(experienceFacets({ viewerIsReviewer: true, byQuality: { unverified: 20, verified: 0, suspect: 0 } }));
  renderShell();
  const badge = await screen.findByRole('link', { name: '20 条经验待终审' });
  fireEvent.click(screen.getByRole('button', { name: '收起主导航' }));
  const entry = screen.getByRole('link', { name: /经验库/ });
  jest.spyOn(entry.closest('aside')!, 'getBoundingClientRect').mockReturnValue({ top: 68, bottom: 568 } as DOMRect);
  jest.spyOn(entry.parentElement!, 'getBoundingClientRect').mockReturnValue({ top: 220, bottom: 268, right: 68, height: 48 } as DOMRect);
  act(() => entry.focus());
  expect(badge).toHaveTextContent('待终审 · 20');
  expect(badge).toHaveAttribute('href', '/experiences?quality=unverified');
  expect(screen.getAllByText('经验库')).toHaveLength(2);
  act(() => badge.focus());
  fireEvent.keyDown(badge, { key: 'Escape' });
  expect(entry).toHaveFocus();
  expect(screen.getAllByText('经验库')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '展开主导航' }));
  expect(badge).toHaveTextContent(/^20$/);
  expect(request).toHaveBeenCalledTimes(1);
});

it('polls every 30s, silently hides errors and aborts on unmount', async () => {
  jest.useFakeTimers();
  let latestSignal: AbortSignal | undefined;
  request.mockImplementation(({ signal }) => { latestSignal = signal; return Promise.resolve(experienceFacets({ viewerIsReviewer: true, byQuality: { unverified: 2, verified: 0, suspect: 0 } })); });
  const view = renderShell();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(await screen.findByTestId('experience-review-badge')).toHaveTextContent('2');
  request.mockRejectedValueOnce(new Error('silent'));
  jest.advanceTimersByTime(EXPERIENCE_REVIEW_POLL_MS);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByTestId('experience-review-badge')).not.toBeInTheDocument());
  view.unmount();
  expect(latestSignal?.aborted).toBe(true);
  jest.advanceTimersByTime(EXPERIENCE_REVIEW_POLL_MS * 2);
  expect(request).toHaveBeenCalledTimes(2);
  jest.useRealTimers();
});

it('does not start or continue polling while the document is hidden', async () => {
  jest.useFakeTimers();
  jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  renderShell();
  expect(request).not.toHaveBeenCalled();
  jest.advanceTimersByTime(EXPERIENCE_REVIEW_POLL_MS * 2);
  expect(request).not.toHaveBeenCalled();
  jest.useRealTimers();
});


it('resumes immediately when visibility returns and stops the hidden request', async () => {
  let visibility: DocumentVisibilityState = 'visible';
  jest.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  request.mockResolvedValue(experienceFacets({ viewerIsReviewer: true, byQuality: { unverified: 1, verified: 0, suspect: 0 } }));
  renderShell();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  visibility = 'hidden';
  fireEvent(document, new Event('visibilitychange'));
  expect(request).toHaveBeenCalledTimes(1);
  visibility = 'visible';
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

it('keeps one badge poller across desktop and open mobile navigation', async () => {
  let desktop = true;
  let mediaListener: (() => void) | undefined;
  (window.matchMedia as jest.Mock).mockImplementation(() => ({
    get matches() { return desktop; },
    addEventListener: (_name: string, listener: () => void) => { mediaListener = listener; },
    removeEventListener: jest.fn(),
  }));
  request.mockResolvedValue(experienceFacets({ viewerIsReviewer: true, byQuality: { unverified: 3, verified: 0, suspect: 0 } }));
  renderShell();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: '打开主导航' }));
  expect(screen.getByRole('dialog', { name: '主导航' })).toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => { desktop = false; mediaListener?.(); });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  expect(screen.getAllByTestId('experience-review-badge')).toHaveLength(1);
});
