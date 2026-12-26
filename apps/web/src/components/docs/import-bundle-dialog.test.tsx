import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { Visibility, type DocSpaceTransferSummary } from '@agent-chamber/shared';
import { ImportBundleDialog } from './import-bundle-dialog';
import { Api } from '@/lib/api';
import { confirm } from '@/lib/notify';
import { downloadTransferBlob } from '@/lib/docspace-transfer';

jest.mock('next-intl', () => ({
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
    const messages: unknown = jest.requireActual('@/i18n/messages/en.json');
    const template =
      `${namespace}.${key}`
        .split('.')
        .reduce(
          (value: unknown, part: string): unknown =>
            value !== null && typeof value === 'object'
              ? (value as Record<string, unknown>)[part]
              : undefined,
          messages,
        ) ?? key;
    return String(template).replace(/\{(\w+)\}/g, (_, name) =>
      String(values?.[name] ?? `{${name}}`),
    );
  },
}));
jest.mock('@/lib/api', () => ({
  Api: {
    docs: {
      transfers: {
        recent: jest.fn(),
        get: jest.fn(),
        createExport: jest.fn(),
        createImport: jest.fn(),
        uploadPart: jest.fn(),
        completeUpload: jest.fn(),
        confirm: jest.fn(),
        retry: jest.fn(),
        content: jest.fn(),
        items: jest.fn(),
      },
    },
  },
}));
jest.mock('@/lib/notify', () => ({ confirm: jest.fn() }));
jest.mock('@/lib/docspace-transfer', () => ({
  ...jest.requireActual('@/lib/docspace-transfer'),
  downloadTransferBlob: jest.fn(),
}));
const api = Api.docs.transfers as jest.Mocked<typeof Api.docs.transfers>;
const confirmation = confirm as jest.MockedFunction<typeof confirm>;
const download = downloadTransferBlob as jest.MockedFunction<typeof downloadTransferBlob>;
const stamp = '2026-10-27T10:00:00.000Z';
const makeJob = (overrides: Partial<DocSpaceTransferSummary> = {}): DocSpaceTransferSummary => ({
  id: 'job-1',
  spaceId: 'space-a',
  kind: 'import',
  status: 'awaiting_confirmation',
  phase: 'validate',
  counters: {
    totalItems: 12,
    succeededItems: 0,
    failedItems: 0,
    uploadedBytes: 8,
    processedBytes: 8,
  },
  preview: {
    sourceSpaceId: 'source-id',
    sourceSpaceName: 'Actual Source',
    sourceVisibility: Visibility.PRIVATE,
    categories: 2,
    routes: 3,
    newDocuments: 4,
    existingDocuments: 5,
    attachments: 6,
    omitted: 7,
    externalReferences: 8,
    partial: true,
  },
  canConfirm: true,
  canRetry: false,
  canDownload: false,
  canOverwriteSpaceMeta: true,
  businessWritesStarted: false,
  nextPart: 2,
  maxPartBytes: 4,
  fileName: 'backup.zip',
  sizeBytes: 8,
  error: null,
  createdAt: stamp,
  updatedAt: stamp,
  expiresAt: '2026-10-28T10:00:00.000Z',
  ...overrides,
});
const emptyItems = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 50,
  totalPages: 0,
  hasPrev: false,
  hasNext: false,
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const props = (
  overrides: Partial<ComponentProps<typeof ImportBundleDialog>> = {},
): ComponentProps<typeof ImportBundleDialog> => ({
  spaceId: 'space-a',
  spaceName: 'Target',
  spaceVisibility: Visibility.OPEN,
  open: true,
  onOpenChange: jest.fn(),
  onImported: jest.fn(),
  ...overrides,
});
const choose = (name = 'backup.zip', contents = '12345678') =>
  fireEvent.change(screen.getByLabelText('Choose ZIP or JSON file'), {
    target: { files: [new File([contents], name)] },
  });
const selectRecent = async (label = 'Import · Awaiting your confirmation') => {
  const button = await screen.findByRole('button', { name: new RegExp(label) });
  await act(async () => {
    fireEvent.click(button);
  });
};

beforeEach(() => {
  jest.resetAllMocks();
  api.recent.mockResolvedValue({ items: [] });
  api.items.mockResolvedValue(emptyItems);
  api.get.mockResolvedValue(makeJob());
  confirmation.mockResolvedValue(true);
  api.content.mockResolvedValue(new Blob(['ZIP'], { type: 'application/zip' }));
  Object.defineProperty(crypto, 'randomUUID', {
    configurable: true,
    value: jest.fn(() => 'stable-request-id'),
  });
});
afterEach(() => jest.useRealTimers());

describe('authoritative preview and permission choices', () => {
  it('uploads raw slices, shows real preview and never confirms automatically', async () => {
    const uploading = makeJob({
      status: 'uploading',
      phase: 'upload',
      preview: null,
      canConfirm: false,
      counters: {
        totalItems: 0,
        succeededItems: 0,
        failedItems: 0,
        uploadedBytes: 0,
        processedBytes: 0,
      },
    });
    api.createImport.mockResolvedValue(uploading);
    api.get.mockResolvedValue(uploading);
    api.uploadPart
      .mockResolvedValueOnce({
        ...uploading,
        nextPart: 1,
        counters: { ...uploading.counters, uploadedBytes: 4 },
      })
      .mockResolvedValueOnce({
        ...uploading,
        nextPart: 2,
        counters: { ...uploading.counters, uploadedBytes: 8 },
      });
    api.completeUpload.mockResolvedValue(makeJob());
    render(<ImportBundleDialog {...props()} />);
    choose();
    expect(await screen.findByTestId('transfer-preview')).toHaveTextContent(
      'Source: Actual Source',
    );
    expect(screen.getByText('Source space ID: source-id')).toBeInTheDocument();
    expect(screen.getByText('Documents: 4 new, 5 existing paths')).toBeInTheDocument();
    expect(screen.getByText('Omitted items: 7 · External references: 8')).toBeInTheDocument();
    expect(screen.getByText(/This is a partial package/)).toBeInTheDocument();
    expect(api.uploadPart.mock.calls.map((call) => (call[3] as Blob).size)).toEqual([4, 4]);
    expect(api.confirm).not.toHaveBeenCalled();
    const overwrite = screen.getByRole('checkbox', { name: /Also replace/ });
    expect(overwrite).not.toBeChecked();
    api.confirm.mockResolvedValue(
      makeJob({
        status: 'completed',
        phase: 'done',
        canConfirm: false,
        businessWritesStarted: true,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Confirm import' }));
    await waitFor(() =>
      expect(api.confirm).toHaveBeenCalledWith('space-a', 'job-1', false, expect.any(AbortSignal)),
    );
    expect(confirmation).not.toHaveBeenCalled();
  });

  it('historical source ID null is clearly unknown and editor does not get metadata overwrite', async () => {
    const job = makeJob({
      canOverwriteSpaceMeta: false,
      preview: { ...makeJob().preview!, sourceSpaceId: null },
    });
    api.recent.mockResolvedValue({ items: [job] });
    api.get.mockResolvedValue(job);
    render(<ImportBundleDialog {...props()} />);
    await selectRecent();
    expect(await screen.findByText(/Source space ID is unknown/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Also replace/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm import' })).toBeEnabled();
  });

  it.each([Visibility.OPEN, Visibility.PRIVATE])(
    'asks extra confirmation only for an actual visibility change: %s',
    async (sourceVisibility) => {
      const job = makeJob({ preview: { ...makeJob().preview!, sourceVisibility } });
      api.recent.mockResolvedValue({ items: [job] });
      api.get.mockResolvedValue(job);
      api.confirm.mockResolvedValue({ ...job, status: 'completed', canConfirm: false });
      render(<ImportBundleDialog {...props()} />);
      await selectRecent();
      fireEvent.click(await screen.findByRole('checkbox', { name: /Also replace/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm import' }));
      await waitFor(() =>
        expect(api.confirm).toHaveBeenCalledWith('space-a', 'job-1', true, expect.any(AbortSignal)),
      );
      expect(confirmation).toHaveBeenCalledTimes(sourceVisibility === Visibility.OPEN ? 0 : 1);
    },
  );

  it('cancelled visibility confirmation makes no business request', async () => {
    api.recent.mockResolvedValue({ items: [makeJob()] });
    confirmation.mockResolvedValue(false);
    render(<ImportBundleDialog {...props()} />);
    await selectRecent();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Also replace/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm import' }));
    await waitFor(() => expect(confirmation).toHaveBeenCalled());
    expect(api.confirm).not.toHaveBeenCalled();
  });

  it('readers can recover/download export but cannot upload/confirm/retry imports', async () => {
    api.recent.mockResolvedValue({ items: [makeJob({ canRetry: true })] });
    render(<ImportBundleDialog {...props({ canImport: false, initialKind: 'export' })} />);
    await selectRecent();
    await screen.findByTestId('transfer-preview');
    expect(screen.queryByLabelText('Choose ZIP or JSON file')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm import' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry failed items' })).not.toBeInTheDocument();
  });
});

describe('recovery, transport failure and request ownership', () => {
  it('double click creates once; uncertain create retry uses the same client key', async () => {
    const creation = deferred<DocSpaceTransferSummary>();
    api.createExport.mockReturnValueOnce(creation.promise);
    const p = props({ initialKind: 'export' });
    render(<ImportBundleDialog {...p} />);
    const button = screen.getByRole('button', { name: 'Create ZIP export' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(api.createExport).toHaveBeenCalledTimes(1);
    await act(async () => creation.reject(new Error('network')));
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not cancel or fail/);
    api.createExport.mockResolvedValue(
      makeJob({
        kind: 'export',
        status: 'completed',
        phase: 'done',
        canConfirm: false,
        canDownload: true,
        preview: null,
      }),
    );
    fireEvent.click(button);
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    expect(api.createExport.mock.calls.map((call) => call[1])).toEqual([
      'stable-request-id',
      'stable-request-id',
    ]);
  });

  it('restored completed export does not auto-download; failed download retries content on same job', async () => {
    const job = makeJob({
      kind: 'export',
      status: 'completed',
      phase: 'done',
      canConfirm: false,
      canDownload: true,
      preview: null,
    });
    api.recent.mockResolvedValue({ items: [job] });
    api.get.mockResolvedValue(job);
    api.content
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Blob(['ZIP']));
    render(<ImportBundleDialog {...props({ initialKind: 'export' })} />);
    await selectRecent('Export · Completed');
    const button = await screen.findByRole('button', { name: 'Download ZIP' });
    expect(api.content).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Download failed');
    fireEvent.click(button);
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    expect(api.content).toHaveBeenCalledTimes(2);
    expect(api.createExport).not.toHaveBeenCalled();
  });

  it('new export polls and automatically downloads once; refreshed completed state does not download again', async () => {
    jest.useFakeTimers();
    const queued = makeJob({
      kind: 'export',
      status: 'queued',
      phase: 'snapshot',
      preview: null,
      canConfirm: false,
    });
    const done = {
      ...queued,
      status: 'completed' as const,
      phase: 'done' as const,
      canDownload: true,
    };
    api.createExport.mockResolvedValue(queued);
    api.get.mockResolvedValue(done);
    render(<ImportBundleDialog {...props({ initialKind: 'export' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create ZIP export' }));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(download).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh job' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('close aborts local polling and reopen restores a server job without resubmitting', async () => {
    jest.useFakeTimers();
    const queued = makeJob({ kind: 'export', status: 'queued', preview: null, canConfirm: false });
    api.createExport.mockResolvedValue(queued);
    api.get.mockResolvedValue(queued);
    const p = props({ initialKind: 'export' });
    const view = render(<ImportBundleDialog {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create ZIP export' }));
    await act(async () => {
      await Promise.resolve();
    });
    const signal = api.createExport.mock.calls[0][2]!;
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(p.onOpenChange).toHaveBeenCalledWith(false);
    view.rerender(<ImportBundleDialog {...p} open={false} />);
    expect(signal.aborted).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(api.get).not.toHaveBeenCalled();
    api.recent.mockResolvedValue({ items: [queued] });
    view.rerender(<ImportBundleDialog {...p} />);
    await act(async () => {
      await Promise.resolve();
    });
    await selectRecent('Export · Queued');
    expect(api.createExport).toHaveBeenCalledTimes(1);
  });

  it('unmount suppresses a late final download', async () => {
    const response = deferred<DocSpaceTransferSummary>();
    api.createExport.mockReturnValue(response.promise);
    const view = render(<ImportBundleDialog {...props({ initialKind: 'export' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create ZIP export' }));
    view.unmount();
    await act(async () =>
      response.resolve(makeJob({ kind: 'export', status: 'completed', canDownload: true })),
    );
    expect(api.content).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it('A→B→A rejects the first visit response even if an adapter ignores AbortSignal', async () => {
    const old = deferred<{ items: DocSpaceTransferSummary[] }>();
    api.recent.mockReturnValueOnce(old.promise);
    const p = props();
    const view = render(<ImportBundleDialog {...p} />);
    view.rerender(<ImportBundleDialog {...p} spaceId="space-b" />);
    view.rerender(<ImportBundleDialog {...p} />);
    await act(async () => old.resolve({ items: [makeJob({ fileName: 'stale-private.zip' })] }));
    expect(screen.queryByText('stale-private.zip')).not.toBeInTheDocument();
  });

  it('recovered upload requires reselecting the original file, then uses current server checkpoint', async () => {
    const job = makeJob({
      status: 'uploading',
      phase: 'upload',
      preview: null,
      canConfirm: false,
      counters: { ...makeJob().counters, uploadedBytes: 3 },
      nextPart: 1,
    });
    api.recent.mockResolvedValue({ items: [job] });
    api.get.mockResolvedValue(job);
    api.uploadPart
      .mockResolvedValueOnce({
        ...job,
        nextPart: 2,
        counters: { ...job.counters, uploadedBytes: 7 },
      })
      .mockResolvedValueOnce({
        ...job,
        nextPart: 3,
        counters: { ...job.counters, uploadedBytes: 8 },
      });
    api.completeUpload.mockResolvedValue(makeJob());
    render(<ImportBundleDialog {...props()} />);
    await selectRecent('Import · Waiting for upload');
    await screen.findByText(/Reselect the original file/);
    expect(api.uploadPart).not.toHaveBeenCalled();
    choose('wrong.zip');
    expect(await screen.findByRole('alert')).toHaveTextContent('same name and size');
    expect(api.uploadPart).not.toHaveBeenCalled();
    choose();
    await screen.findByTestId('transfer-preview');
    expect(api.uploadPart.mock.calls.map((call) => call[3].size)).toEqual([4, 1]);
    expect(api.createImport).not.toHaveBeenCalled();
    expect(api.confirm).not.toHaveBeenCalled();
  });

  it('only server canRetry enables same-job retry, paginates results and invalidates partial writes', async () => {
    const job = makeJob({
      status: 'completed_with_errors',
      phase: 'done',
      canConfirm: false,
      canRetry: true,
      businessWritesStarted: true,
    });
    api.recent.mockResolvedValue({ items: [job] });
    api.get.mockResolvedValue(job);
    api.retry.mockResolvedValue({ ...job, status: 'queued' });
    api.items.mockResolvedValue({
      ...emptyItems,
      items: [
        {
          id: 'item-1',
          phase: 'documents',
          sourceKey: 'guide.md',
          status: 'failed',
          targetId: null,
          error: { code: '409', message: 'Target changed' },
          attempt: 1,
        },
      ],
      total: 51,
      totalPages: 2,
      hasNext: true,
    });
    const p = props();
    render(<ImportBundleDialog {...p} />);
    await selectRecent('Import · Completed with errors');
    expect(await screen.findByText('Target changed')).toBeInTheDocument();
    expect(p.onImported).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() =>
      expect(api.items).toHaveBeenCalledWith('space-a', 'job-1', 2, false, expect.any(AbortSignal)),
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show failed items only' }));
    await waitFor(() =>
      expect(api.items).toHaveBeenCalledWith('space-a', 'job-1', 1, true, expect.any(AbortSignal)),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed items' }));
    await waitFor(() =>
      expect(api.retry).toHaveBeenCalledWith('space-a', 'job-1', 'import', expect.any(AbortSignal)),
    );
    expect(api.createImport).not.toHaveBeenCalled();
  });

  it('nonretryable failed archive has no retry or confirm action', async () => {
    const job = makeJob({ status: 'failed', canRetry: false, canConfirm: false, preview: null });
    api.recent.mockResolvedValue({ items: [job] });
    api.get.mockResolvedValue(job);
    render(<ImportBundleDialog {...props()} />);
    await selectRecent('Import · Failed');
    await screen.findByText(/Work items across phases/);
    expect(screen.queryByRole('button', { name: 'Retry failed items' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm import' })).not.toBeInTheDocument();
  });
});

describe('confirmation replay and late responses', () => {
  it('freezes the sent overwrite choice after a lost response and blocks double confirmation', async () => {
    const response = deferred<DocSpaceTransferSummary>();
    api.recent.mockResolvedValue({ items: [makeJob()] });
    api.confirm
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(makeJob({ status: 'completed', canConfirm: false }));
    render(<ImportBundleDialog {...props()} />);
    await selectRecent();
    const checkbox = screen.getByRole('checkbox', { name: /Also replace/ });
    const button = screen.getByRole('button', { name: 'Confirm import' });
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(api.confirm).toHaveBeenCalledTimes(1);
    await act(async () => response.reject(new Error('response lost')));
    expect(checkbox).toBeDisabled();
    fireEvent.click(button);
    await waitFor(() => expect(api.confirm).toHaveBeenCalledTimes(2));
    expect(api.confirm.mock.calls.map((call) => call[2])).toEqual([false, false]);
  });

  it('closing while authenticated Blob is pending suppresses its late download', async () => {
    const content = deferred<Blob>();
    const job = makeJob({
      kind: 'export',
      status: 'completed',
      preview: null,
      canConfirm: false,
      canDownload: true,
    });
    api.recent.mockResolvedValue({ items: [job] });
    api.get.mockResolvedValue(job);
    api.content.mockReturnValue(content.promise);
    const p = props({ initialKind: 'export' });
    const view = render(<ImportBundleDialog {...p} />);
    await selectRecent('Export · Completed');
    fireEvent.click(screen.getByRole('button', { name: 'Download ZIP' }));
    view.rerender(<ImportBundleDialog {...p} open={false} />);
    await act(async () => content.resolve(new Blob(['ZIP'])));
    expect(download).not.toHaveBeenCalled();
    expect(api.content.mock.calls[0][2]!.aborted).toBe(true);
  });

  it('A→B→A ignores a late selected-job response, not only the recent list', async () => {
    const old = deferred<DocSpaceTransferSummary>();
    api.recent.mockResolvedValue({ items: [makeJob()] });
    api.get.mockReturnValueOnce(old.promise);
    const p = props();
    const view = render(<ImportBundleDialog {...p} />);
    fireEvent.click(await screen.findByRole('button', { name: /Import · Awaiting/ }));
    view.rerender(<ImportBundleDialog {...p} spaceId="space-b" />);
    api.recent.mockResolvedValue({ items: [] });
    view.rerender(<ImportBundleDialog {...p} />);
    await act(async () =>
      old.resolve(makeJob({ preview: { ...makeJob().preview!, sourceSpaceName: 'Stale Source' } })),
    );
    expect(screen.queryByText('Source: Stale Source')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transfer-preview')).not.toBeInTheDocument();
  });

  it('historical JSON is uploaded unchanged without client text parsing', async () => {
    const job = makeJob({
      status: 'uploading',
      preview: null,
      canConfirm: false,
      fileName: 'legacy.json',
      counters: { ...makeJob().counters, uploadedBytes: 0 },
    });
    api.createImport.mockResolvedValue(job);
    api.get.mockResolvedValue(job);
    api.uploadPart
      .mockResolvedValueOnce({
        ...job,
        counters: { ...job.counters, uploadedBytes: 4 },
        nextPart: 1,
      })
      .mockResolvedValueOnce({
        ...job,
        counters: { ...job.counters, uploadedBytes: 8 },
        nextPart: 2,
      });
    api.completeUpload.mockResolvedValue(
      makeJob({ fileName: 'legacy.json', preview: { ...makeJob().preview!, sourceSpaceId: null } }),
    );
    const file = new File(['{"x": 1}'], 'legacy.json');
    const text = jest.fn(() => {
      throw new Error('must not read');
    });
    Object.defineProperty(file, 'text', { value: text });
    render(<ImportBundleDialog {...props()} />);
    fireEvent.change(screen.getByLabelText('Choose ZIP or JSON file'), {
      target: { files: [file] },
    });
    await screen.findByText(/Source space ID is unknown/);
    expect(text).not.toHaveBeenCalled();
    expect(api.createImport).toHaveBeenCalledWith(
      'space-a',
      { clientRequestId: 'stable-request-id', fileName: 'legacy.json', sizeBytes: 8 },
      expect.any(AbortSignal),
    );
    expect(api.confirm).not.toHaveBeenCalled();
  });

  it('a failed result-page request retains its denominator and retries that page without skipping', async () => {
    const job = makeJob({
      status: 'completed_with_errors',
      canConfirm: false,
      businessWritesStarted: true,
    });
    api.recent.mockResolvedValue({ items: [job] });
    api.get.mockResolvedValue(job);
    const first = { ...emptyItems, total: 51, totalPages: 2, hasNext: true };
    api.items
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ ...first, page: 2, hasNext: false, hasPrev: true });
    render(<ImportBundleDialog {...props()} />);
    await selectRecent('Import · Completed with errors');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load item results');
    expect(screen.getByText('Results page 1 of 2 · 51 matching items')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Results page 2 of 2 · 51 matching items');
    expect(api.items.mock.calls.map((call) => call[2])).toEqual([1, 2, 2]);
  });
});

describe('foreground refresh supersedes polling', () => {
  it('rejects an older poll even when server timestamps share the same millisecond', async () => {
    jest.useFakeTimers();
    const stale = deferred<DocSpaceTransferSummary>();
    const queued = makeJob({
      kind: 'export',
      status: 'queued',
      phase: 'snapshot',
      preview: null,
      canConfirm: false,
    });
    const done = {
      ...queued,
      status: 'completed' as const,
      phase: 'done' as const,
      canDownload: true,
    };
    api.createExport.mockResolvedValue(queued);
    api.get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(done);
    render(<ImportBundleDialog {...props({ initialKind: 'export' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create ZIP export' }));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh job' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Export · Completed · Done')).toBeInTheDocument();
    await act(async () => stale.resolve({ ...queued, status: 'running' }));
    expect(screen.getByText('Export · Completed · Done')).toBeInTheDocument();
    expect(download).toHaveBeenCalledTimes(1);
  });
});
